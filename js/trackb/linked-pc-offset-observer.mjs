// SPDX-License-Identifier: MIT
import {sameBytes} from './same-bytes.mjs';

const MAX_PC = 1n << 47n;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 2048;
const MAX_BUCKET = 8;

function privateBytes(bytes) {
  return bytes instanceof Uint8Array &&
    (typeof SharedArrayBuffer === 'undefined' || !(bytes.buffer instanceof SharedArrayBuffer));
}
function uint(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
}
function copy(bytes) {
  const result = new Uint8Array(bytes.byteLength);
  result.set(bytes);
  return result;
}
function valid(key, value) {
  if (!key || !value) return false;
  const {pc, input, limit, pages} = key;
  const {wasm, decoded, consumed, exitOffset} = value;
  if (typeof pc !== 'bigint' || pc <= 0n || pc >= MAX_PC || !privateBytes(input) ||
      !input.length || input.length > 4096 - Number(pc & 4095n) ||
      !uint(limit) || limit <= 1 || !uint(pages) || !privateBytes(wasm) || wasm.length < 8 ||
      wasm[0] !== 0 || wasm[1] !== 97 || wasm[2] !== 115 || wasm[3] !== 109 ||
      wasm[4] !== 1 || wasm[5] !== 0 || wasm[6] !== 0 || wasm[7] !== 0 ||
      !uint(decoded) || decoded > limit || !uint(consumed) || consumed > input.length ||
      decoded > consumed || typeof exitOffset !== 'bigint' || !exitOffset ||
      exitOffset < -4095n || exitOffset > 4095n) return false;
  const target = pc + exitOffset, offset = (pc & 4095n) + exitOffset;
  return target > 0n && target < MAX_PC && offset >= 0n && offset < 4096n;
}
function prefixEqual(a, b, n) {
  for (let i = 0; i < n; ++i) if (a[i] !== b[i]) return false;
  return true;
}
// Hash only selects a bounded bucket. Prefix and full output are compared
// independently below. The consumed prefix is a diagnostic key, not proof
// that the compiler read no bytes beyond that prefix.
function hash(input, consumed, limit, pages) {
  let h = 0x811c9dc5;
  for (const n of [consumed, limit, pages]) h = Math.imul(h ^ n, 0x01000193) >>> 0;
  const count = Math.min(16, consumed);
  for (let i = 0; i < count; ++i) {
    const pos = count === 1 ? 0 : Math.floor(i * (consumed - 1) / (count - 1));
    h = Math.imul(h ^ input[pos] ^ (pos & 255), 0x01000193) >>> 0;
  }
  return h;
}
function counters() {
  return {records:0, invalid:0, crossOffsetPrefix:0, crossOffsetFullWindow:0,
    crossOffsetExactOutput:0, crossOffsetExactFullWindow:0, crossOffsetExactPrefixOnly:0,
    crossOffsetDifferentOutput:0, samePCConflicts:0, bucketDrops:0, evictions:0,
    entries:0, bytes:0};
}

// Diagnostic only. A record is an independently compiled, proven result.
// Comparing a consumed prefix and even identical output does NOT authorize
// reuse at a different offset. No code, address, or guest view is returned.
export function createLinkedPCOffsetObserver() {
  const buckets = new Map(), lru = new Map();
  let stats = counters();
  function remove(entry) {
    if (!lru.delete(entry)) return;
    const bucket = buckets.get(entry.hash);
    bucket.delete(entry);
    if (!bucket.size) buckets.delete(entry.hash);
    --stats.entries; stats.bytes -= entry.size; ++stats.evictions;
  }
  function record(key, value) {
    ++stats.records;
    if (!valid(key, value)) { ++stats.invalid; return; }
    const {pc, input, limit, pages} = key;
    const {wasm, decoded, consumed, exitOffset} = value;
    const h = hash(input, consumed, limit, pages);
    let bucket = buckets.get(h);
    let duplicate = false, prefix = false, full = false, equal = false,
      equalFull = false, equalPrefixOnly = false, different = false;
    if (bucket) for (const old of bucket) {
      if (old.limit !== limit || old.pages !== pages || old.consumed !== consumed ||
          !prefixEqual(old.input, input, consumed)) continue;
      const fullMatch = sameBytes(old.input, input);
      const outputMatch = old.decoded === decoded && old.exitOffset === exitOffset &&
        sameBytes(old.wasm, wasm);
      if (old.pc === pc && fullMatch) {
        duplicate = true;
        if (!outputMatch) ++stats.samePCConflicts;
      }
      if ((old.pc & 4095n) === (pc & 4095n)) continue;
      prefix = true;
      if (fullMatch) full = true;
      if (outputMatch) {
        equal = true;
        if (fullMatch) equalFull = true;
        else equalPrefixOnly = true;
      } else different = true;
    }
    if (prefix) ++stats.crossOffsetPrefix;
    if (full) ++stats.crossOffsetFullWindow;
    if (equal) ++stats.crossOffsetExactOutput;
    if (equalFull) ++stats.crossOffsetExactFullWindow;
    if (equalPrefixOnly) ++stats.crossOffsetExactPrefixOnly;
    if (different) ++stats.crossOffsetDifferentOutput;
    if (duplicate) return;
    const size = input.byteLength + wasm.byteLength;
    if (size > MAX_BYTES || (bucket && bucket.size >= MAX_BUCKET)) {
      ++stats.bucketDrops; return;
    }
    // Own both byte arrays before publishing into the bounded index.
    const entry = {pc, limit, pages, consumed, decoded, exitOffset, hash:h, size,
      input:copy(input), wasm:copy(wasm)};
    while (lru.size >= MAX_ENTRIES || stats.bytes + size > MAX_BYTES)
      remove(lru.keys().next().value);
    bucket = buckets.get(h);
    if (!bucket) { bucket = new Set(); buckets.set(h, bucket); }
    bucket.add(entry); lru.set(entry, true);
    ++stats.entries; stats.bytes += size;
  }
  function clear() { buckets.clear(); lru.clear(); stats = counters(); }
  return {record, clear, snapshot:() => ({...stats, maxBytes:MAX_BYTES, maxEntries:MAX_ENTRIES})};
}
