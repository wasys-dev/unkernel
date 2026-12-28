// SPDX-License-Identifier: MIT
import {sameBytes} from './same-bytes.mjs';

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 32768;
const MAX_BUCKET = 32;
const PAGE = 4096;
const MAX_PC = 1n << 47n;

function uint(n) { return Number.isSafeInteger(n) && n > 0 && n <= 0xffffffff; }
function shared(bytes) {
  return typeof SharedArrayBuffer !== 'undefined' && bytes.buffer instanceof SharedArrayBuffer;
}
function copy(bytes) {
  const out = new Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out;
}
function isWasm(bytes) {
  return bytes.length >= 8 && bytes[0] === 0 && bytes[1] === 97 &&
    bytes[2] === 115 && bytes[3] === 109 && bytes[4] === 1 &&
    bytes[5] === 0 && bytes[6] === 0 && bytes[7] === 0;
}
function counters() {
  return {records:0, stagedSkipped:0, invalid:0, oversized:0, storageDrops:0,
    samePC:0, otherPC:0, samePCWasmEqual:0, otherPCWasmEqual:0,
    samePCBoth1:0, otherPCBoth1:0, samePCWasmEqualBoth1:0, otherPCWasmEqualBoth1:0,
    evictions:0, bucketEvictions:0};
}
function matrix() { return Array.from({length:6}, () => Array(6).fill(0)); }
function statusCounters() {
  return Array.from({length:6}, () => ({records:0, samePC:0, otherPC:0,
    samePCWasmEqual:0, otherPCWasmEqual:0, samePCBoth1:0, otherPCBoth1:0,
    samePCWasmEqualBoth1:0, otherPCWasmEqualBoth1:0}));
}

// Sampling selects a bounded bucket only; matches always compare the complete
// input and context. Neither a match nor status is used to replay anything.
function hash(offset, input, limit, pages) {
  let h = 0x811c9dc5;
  for (const n of [offset, input.byteLength, limit, pages]) {
    h = Math.imul(h ^ n, 0x01000193) >>> 0;
    h = Math.imul(h ^ (n >>> 16), 0x01000193) >>> 0;
  }
  const count = Math.min(16, input.byteLength);
  for (let i = 0; i < count; ++i) {
    const pos = count === 1 ? 0 : Math.floor(i * (input.byteLength - 1) / (count - 1));
    h = Math.imul(h ^ input[pos] ^ (pos & 255), 0x01000193) >>> 0;
  }
  return (h ^ (h >>> 16)) >>> 0;
}

// Counts are per observed record, not per matching pair. A record can count
// in both samePC and otherPC when both kinds of prior record are present.
// Status matrices count each prior status at most once per current record.
export function createLinkedPCObserver() {
  const buckets = new Map(), lru = new Map();
  let stats = counters(), byStatus = statusCounters(), samePCStatusPairs = matrix();
  let otherPCStatusPairs = matrix(), bytes = 0;

  function touch(entry) {
    lru.delete(entry);
    lru.set(entry, true);
    const bucket = buckets.get(entry.hash);
    bucket.delete(entry);
    bucket.add(entry);
  }
  function evict(entry, bucketEviction = false) {
    if (!lru.delete(entry)) return;
    const bucket = buckets.get(entry.hash);
    bucket.delete(entry);
    if (!bucket.size) buckets.delete(entry.hash);
    bytes -= entry.storage.byteLength;
    ++stats.evictions;
    if (bucketEviction) ++stats.bucketEvictions;
  }
  function recordImpl(record) {
    if (!record) { ++stats.invalid; return false; }
    let {pc, input, limit, pages, wasm, status, staged} = record;
    if (staged === true) { ++stats.stagedSkipped; return false; }
    if (staged !== false || typeof pc !== 'bigint' || pc < 0n || pc >= MAX_PC ||
        !(input instanceof Uint8Array) || !(wasm instanceof Uint8Array) ||
        !uint(limit) || !uint(pages) || !Number.isInteger(status) || status < 0 || status > 5) {
      ++stats.invalid;
      return false;
    }
    const offset = Number(pc & 4095n);
    if (!input.byteLength || input.byteLength > PAGE - offset ||
        wasm.byteLength < 8) { ++stats.invalid; return false; }
    const size = input.byteLength + wasm.byteLength;
    if (size > MAX_BYTES) { ++stats.oversized; return false; }
    // Shared views can change concurrently. Compare one private snapshot.
    if (shared(input)) input = copy(input);
    if (shared(wasm)) wasm = copy(wasm);
    if (!isWasm(wasm)) { ++stats.invalid; return false; }

    const h = hash(offset, input, limit, pages);
    let bucket = buckets.get(h), duplicate = null;
    let sameMask = 0, otherMask = 0, sameEqual = false, otherEqual = false;
    let sameEqual1 = false, otherEqual1 = false;
    if (bucket) for (const entry of bucket) {
      if (entry.offset !== offset || entry.limit !== limit || entry.pages !== pages ||
          !sameBytes(entry.input, input)) continue;
      const samePC = entry.pc === pc;
      const equal = sameBytes(entry.wasm, wasm);
      if (samePC) {
        sameMask |= 1 << entry.status;
        if (equal) {
          sameEqual = true;
          if (status === 1 && entry.status === 1) sameEqual1 = true;
          if (entry.status === status) duplicate = entry;
        }
      } else {
        otherMask |= 1 << entry.status;
        if (equal) {
          otherEqual = true;
          if (status === 1 && entry.status === 1) otherEqual1 = true;
        }
      }
    }

    ++stats.records;
    const counts = byStatus[status];
    ++counts.records;
    function add(name, condition) {
      if (condition) { ++stats[name]; ++counts[name]; }
    }
    add('samePC', sameMask !== 0);
    add('otherPC', otherMask !== 0);
    add('samePCWasmEqual', sameEqual);
    add('otherPCWasmEqual', otherEqual);
    add('samePCBoth1', status === 1 && (sameMask & 2) !== 0);
    add('otherPCBoth1', status === 1 && (otherMask & 2) !== 0);
    add('samePCWasmEqualBoth1', sameEqual1);
    add('otherPCWasmEqualBoth1', otherEqual1);
    for (let i = 0; i < 6; ++i) {
      if (sameMask & (1 << i)) ++samePCStatusPairs[status][i];
      if (otherMask & (1 << i)) ++otherPCStatusPairs[status][i];
    }
    if (duplicate) { touch(duplicate); return true; }

    // Make room before allocating the owned backing. The payload limit
    // includes all retained input and Wasm bytes; metadata is bounded too.
    while (lru.size >= MAX_ENTRIES || bytes + size > MAX_BYTES) {
      const oldest = lru.keys().next().value;
      if (!oldest) { ++stats.storageDrops; return true; }
      evict(oldest);
    }
    bucket = buckets.get(h);
    if (bucket && bucket.size >= MAX_BUCKET) {
      evict(bucket.values().next().value, true);
      bucket = buckets.get(h);
    }
    let storage;
    try {
      storage = new Uint8Array(size);
      storage.set(input);
      storage.set(wasm, input.byteLength);
    } catch {
      ++stats.storageDrops;
      return true;
    }
    if (!bucket) { bucket = new Set(); buckets.set(h, bucket); }
    const entry = {pc, offset, limit, pages, status, hash:h, storage,
      input:storage.subarray(0, input.byteLength), wasm:storage.subarray(input.byteLength)};
    bucket.add(entry);
    lru.set(entry, true);
    bytes += size;
    return true;
  }
  function record(value) {
    try { return recordImpl(value); }
    catch { ++stats.invalid; return false; }
  }
  function snapshot() {
    return {...stats, entries:lru.size, bytes, maxBytes:MAX_BYTES, maxEntries:MAX_ENTRIES,
      byStatus:byStatus.map(c => ({...c})),
      samePCStatusPairs:samePCStatusPairs.map(row => [...row]),
      otherPCStatusPairs:otherPCStatusPairs.map(row => [...row])};
  }
  function clear() {
    buckets.clear(); lru.clear(); bytes = 0;
    stats = counters(); byStatus = statusCounters();
    samePCStatusPairs = matrix(); otherPCStatusPairs = matrix();
  }
  return {record, snapshot, clear};
}
