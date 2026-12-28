// SPDX-License-Identifier: MIT
// Per-compiler CIR3 relocation hints. The exporter must explicitly certify the
// relocation mask. This cache never grants execution: callers must still use
// the normal stage_draft and kernel authorization path for every result.
import {sameBytes} from './same-bytes.mjs';
const MAX_ENTRIES = 4096;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_BUCKET = 8;
const LOW_END = 1n << 47n;
const HEADER = 40;
const MAX_RECORDS = 128;

function ordinaryBytes(bytes, max) {
  try {
    if (!(bytes instanceof Uint8Array) ||
        Object.prototype.toString.call(bytes.buffer) !== '[object ArrayBuffer]') return false;
    const offset = bytes.byteOffset, length = bytes.byteLength, backing = bytes.buffer.byteLength;
    return Number.isSafeInteger(offset) && Number.isSafeInteger(length) &&
      Number.isSafeInteger(backing) && offset >= 0 && length > 0 && length <= max &&
      offset <= backing && length <= backing - offset;
  } catch { return false; }
}
function copyBytes(bytes) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}
function low(address) { return address >= 0n && address < LOW_END; }
function keyInfo(pc, bytes, limit, pages, profile) {
  if (typeof pc !== 'bigint' || !low(pc) || !ordinaryBytes(bytes, 4096) ||
      !Number.isSafeInteger(limit) || limit <= 0 || limit > 256 ||
      !Number.isSafeInteger(pages) || pages <= 0 || pages > 262144 ||
      (profile !== 0 && profile !== 1)) return null;
  const offset = Number(pc & 4095n);
  if (bytes.byteLength > 4096 - offset || pc + BigInt(bytes.byteLength) > LOW_END) return null;
  // Sample a prefix for bucket selection. Always compare the full snapshot.
  let hash = 0x811c9dc5;
  for (let i = 0, n = Math.min(bytes.byteLength, 16); i < n; ++i)
    hash = Math.imul(hash ^ bytes[i], 0x01000193) >>> 0;
  return {pc, bytes, limit, pages, profile,
    bucket:`${offset}:${limit}:${pages}:${profile}:${bytes.byteLength}:${hash}`};
}

// Only the certified single-block shapes are accepted. A direct JMP may have
// a zero +16 (mask 5) or the sequential address (mask 7). The explicit mask,
// never a guess from the bytes, certifies other CIR operands.
function validateArtifact(key, artifact) {
  if (!artifact || typeof artifact !== 'object') return null;
  const {cir, consumedBytes, decoded, relocationMask} = artifact;
  if (!ordinaryBytes(cir, HEADER + 16 * MAX_RECORDS) || cir.byteLength < HEADER ||
      !Number.isSafeInteger(consumedBytes) || consumedBytes <= 0 || consumedBytes > key.bytes.byteLength ||
      !Number.isSafeInteger(decoded) || decoded <= 0 || decoded > 64 || decoded > key.limit ||
      (relocationMask !== 3 && relocationMask !== 5 && relocationMask !== 7)) return null;
  const view = new DataView(cir.buffer, cir.byteOffset, cir.byteLength);
  if (view.getUint32(0, true) !== 0x33524943 || view.getUint32(4, true) !== cir.byteLength ||
      view.getBigUint64(8, true) !== key.pc || view.getUint16(34, true) !== decoded) return null;
  const records = view.getUint32(36, true);
  if (records > MAX_RECORDS || cir.byteLength !== HEADER + records * 16) return null;
  const term = view.getUint8(32), cond = view.getUint8(33);
  const fallthrough = view.getBigUint64(16, true), taken = view.getBigUint64(24, true);
  const next = key.pc + BigInt(consumedBytes);
  if (!low(next)) return null;
  if (term === 0) {
    if (relocationMask !== 3 || fallthrough !== next || cond !== 0 || taken !== 0n || records === 0)
      return null;
  } else if (term === 1) {
    if (cond !== 0 || !low(taken) ||
        !((relocationMask === 5 && fallthrough === 0n) ||
          (relocationMask === 7 && fallthrough === next))) return null;
  } else if (term === 2) {
    if (relocationMask !== 7 || fallthrough !== next || cond > 15 || !low(taken)) return null;
  } else return null;
  return {cir, consumedBytes, decoded, relocationMask};
}

function relocate(entry, pc) {
  const delta = pc - entry.pc;
  const source = new DataView(entry.cir.buffer, entry.cir.byteOffset, entry.cir.byteLength);
  const fallthrough = source.getBigUint64(16, true);
  const taken = source.getBigUint64(24, true);
  const next = pc + BigInt(entry.consumedBytes);
  if (!low(next)) return null;
  const newFallthrough = (entry.mask & 2) ? fallthrough + delta : fallthrough;
  const newTaken = (entry.mask & 4) ? taken + delta : taken;
  if (((entry.mask & 2) && (newFallthrough !== next || !low(newFallthrough))) ||
      ((entry.mask & 4) && !low(newTaken))) return null;
  try {
    const cir = copyBytes(entry.cir);
    const view = new DataView(cir.buffer);
    view.setBigUint64(8, pc, true);
    if (entry.mask & 2) view.setBigUint64(16, newFallthrough, true);
    if (entry.mask & 4) view.setBigUint64(24, newTaken, true);
    return {cir, consumedBytes:entry.consumedBytes, decoded:entry.decoded, sourcePC:entry.pc};
  } catch { return null; }
}

export function createRelocationMemo() {
  const buckets = new Map();
  const lru = new Map();
  // At most MAX_ENTRIES (4096) live contributors per counter. Collisions
  // only cost a full lookup. A negative result skips even the string key.
  const present = new Uint16Array(4096);
  const index = (pc, bytes) => Number(pc & 4095n) ^ (bytes[0] << 4);
  const stats = {lookups:0, hits:0, misses:0, remembers:0, stored:0, rejected:0, evictions:0};
  let bytesUsed = 0;
  function remove(entry, eviction = false) {
    const bucket = buckets.get(entry.bucket);
    if (!bucket?.delete(entry)) return;
    if (!bucket.size) buckets.delete(entry.bucket);
    lru.delete(entry);
    present[index(entry.pc, entry.input)]--;
    bytesUsed -= entry.size;
    if (eviction) stats.evictions++;
  }
  function lookup(pc, bytes, limit, pages, profile) {
    stats.lookups++;
    if (typeof pc !== 'bigint' || !(bytes instanceof Uint8Array) || !present[index(pc, bytes)]) {
      stats.misses++;
      return null;
    }
    const key = keyInfo(pc, bytes, limit, pages, profile);
    if (key) {
      const bucket = buckets.get(key.bucket);
      if (bucket) for (const entry of bucket) {
        if (entry.pc === pc || !sameBytes(entry.input, bytes)) continue;
        const result = relocate(entry, pc);
        if (!result) continue;
        lru.delete(entry); lru.set(entry, true);
        stats.hits++;
        return result;
      }
    }
    stats.misses++;
    return null;
  }
  function remember(pc, bytes, limit, pages, profile, artifact) {
    stats.remembers++;
    const key = keyInfo(pc, bytes, limit, pages, profile);
    let valid;
    try { valid = key && validateArtifact(key, artifact); }
    catch { valid = null; }
    if (!valid) { stats.rejected++; return null; }
    let input, cir;
    try {
      input = copyBytes(bytes);
      cir = copyBytes(valid.cir);
    } catch { stats.rejected++; return null; }
    const size = input.byteLength + cir.byteLength;
    if (size > MAX_BYTES) { stats.rejected++; return null; }
    let bucket = buckets.get(key.bucket);
    if (bucket) for (const entry of bucket) {
      if (entry.pc === pc && sameBytes(entry.input, input)) { remove(entry); break; }
    }
    bucket = buckets.get(key.bucket);
    if (bucket?.size >= MAX_BUCKET) remove(bucket.values().next().value, true);
    while (lru.size >= MAX_ENTRIES || bytesUsed + size > MAX_BYTES)
      remove(lru.keys().next().value, true);
    bucket = buckets.get(key.bucket);
    if (!bucket) buckets.set(key.bucket, bucket = new Set());
    const entry = {pc, bucket:key.bucket, input, cir, size, mask:valid.relocationMask,
      consumedBytes:valid.consumedBytes, decoded:valid.decoded};
    bucket.add(entry); lru.set(entry, true); bytesUsed += size; stats.stored++;
    present[index(pc, input)]++;
    return true;
  }
  function snapshot() { return {...stats, entries:lru.size, bytes:bytesUsed, limitBytes:MAX_BYTES}; }
  function clear() { buckets.clear(); lru.clear(); present.fill(0); bytesUsed = 0; }
  return {lookup, remember, snapshot, clear};
}
