// SPDX-License-Identifier: MIT
import {createLinkedPCIndex} from './linked-pc-index.mjs';

const MAX_PC = 1n << 47n;
const MAX_BYTES = 4194304;
const MAX_ENTRIES = 2048;
function uint(n) { return Number.isSafeInteger(n) && n > 0 && n <= 0xffffffff; }
function privateBytes(bytes) {
  return bytes instanceof Uint8Array &&
    (typeof SharedArrayBuffer === 'undefined' || !(bytes.buffer instanceof SharedArrayBuffer));
}
function wasmHeader(bytes) {
  return privateBytes(bytes) && bytes.length >= 8 && bytes[0] === 0 && bytes[1] === 97 &&
    bytes[2] === 115 && bytes[3] === 109 && bytes[4] === 1 &&
    bytes[5] === 0 && bytes[6] === 0 && bytes[7] === 0;
}
function parts(key) {
  if (!key) return null;
  const {pc, input, limit, pages, staged = false} = key;
  if (staged !== false || typeof pc !== 'bigint' || pc <= 0n || pc >= MAX_PC ||
      !privateBytes(input) || !input.byteLength || !uint(limit) || limit <= 1 || !uint(pages))
    return null;
  const offset = pc & 4095n;
  if (BigInt(input.byteLength) > 4096n - offset ||
      BigInt(input.byteLength) > MAX_PC - pc) return null;
  return {pc, input, limit, pages};
}
function validValue(key, value) {
  if (!value) return null;
  const {wasm, decoded, consumed, exitOffset} = value;
  if (!wasmHeader(wasm) || !uint(decoded) || decoded > key.limit ||
      !uint(consumed) || consumed > key.input.byteLength || decoded > consumed ||
      typeof exitOffset !== 'bigint' || exitOffset === 0n ||
      exitOffset < -4095n || exitOffset > 4095n) return null;
  const offset = (key.pc & 4095n) + exitOffset;
  const target = key.pc + exitOffset;
  if (offset < 0n || offset >= 4096n || target <= 0n || target >= MAX_PC) return null;
  return {wasm, decoded, consumed, exitOffset};
}
function counters() {
  return {lookups:0, hits:0, misses:0, invalidKeys:0, invalidValues:0,
    invalidCapacity:0, capacityMisses:0, remembers:0, rejected:0, derivedStores:0};
}

// One instance per VM and fixed compiler profile. The caller must first
// authorize the current page and supply its fresh exact bytes; remember() is
// only for independently proved relocatable single-page outputs. No authority,
// guest view, instance or execution state is cached. A hit is a private copy,
// and does not authorize installation or execution at the destination.
export function createLinkedPCReplay({maxBytes = MAX_BYTES, maxEntries = MAX_ENTRIES, fastReject = false} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_BYTES ||
      !Number.isSafeInteger(maxEntries) || maxEntries < 0 || maxEntries > MAX_ENTRIES)
    throw new RangeError('invalid linked PC replay budget');
  const limits = {maxBytes, maxEntries, fastReject};
  let index = createLinkedPCIndex(limits), stats = counters();
  // Avoid copying a previously retained pair on every alternating hit.
  // This hint only skips an optional insertion; it never selects an output.
  let pairA = 0n, pairB = 0n, pairLimit = 0, pairPages = 0;

  function remember(key, value) {
    ++stats.remembers;
    pairA = pairB = 0n; // An insertion can evict either member of the pair.
    let k, v;
    try { k = parts(key); } catch { k = null; }
    if (!k) { ++stats.invalidKeys; ++stats.rejected; return false; }
    try { v = validValue(k, value); } catch { v = null; }
    if (!v) { ++stats.invalidValues; ++stats.rejected; return false; }
    if (!index.remember(k, v)) { ++stats.rejected; return false; }
    return true;
  }

  function lookup(key, capacity) {
    ++stats.lookups;
    let k;
    try { k = parts(key); } catch { k = null; }
    if (!k) { ++stats.invalidKeys; ++stats.misses; return null; }
    if (!Number.isSafeInteger(capacity) || capacity < 0 || capacity > 0xffffffff) {
      ++stats.invalidCapacity; ++stats.misses; return null;
    }
    const hit = index.lookup(k);
    if (!hit) { ++stats.misses; return null; }
    // The index checks all bytes, context, and offset, and excludes the same
    // PC. Recheck both extents and the exit at the destination before use.
    const source = parts({...k, pc:hit.sourcePC});
    const sourceValue = source && validValue(source, hit.value);
    const value = sourceValue && validValue(k, sourceValue);
    if (!value || hit.sourcePC === k.pc || (hit.sourcePC & 4095n) !== (k.pc & 4095n)) {
      ++stats.invalidValues; ++stats.misses; return null;
    }
    if (value.wasm.byteLength > capacity) {
      ++stats.capacityMisses; ++stats.misses; return null;
    }
    ++stats.hits;
    // Keep a second origin for A/B/A without repeatedly copying the same
    // pair. This hint cannot grant a hit: lookup above always compares bytes.
    const pairKnown = pairLimit === k.limit && pairPages === k.pages &&
      ((pairA === hit.sourcePC && pairB === k.pc) ||
       (pairB === hit.sourcePC && pairA === k.pc));
    if (!pairKnown) {
      pairA = pairB = 0n;
      if (index.remember(k, value)) {
        ++stats.derivedStores;
        // Both entries remain resident if the budget can hold two copies:
        // lookup just touched the source and remember inserted the target.
        if (maxEntries >= 2 && 2 * (k.input.byteLength + value.wasm.byteLength) <= maxBytes) {
          pairA = hit.sourcePC; pairB = k.pc; pairLimit = k.limit; pairPages = k.pages;
        }
      }
    }
    return value; // The index returned a private copy.
  }

  function snapshot() {
    const s = index.snapshot();
    return {...stats, entries:s.entries, bytes:s.bytes, maxBytes:s.maxBytes,
      maxEntries:s.maxEntries, evictions:s.evictions, bucketDrops:s.bucketDrops,
      offsetMisses:s.offsetMisses};
  }
  function clear() {
    index.clear();
    index = createLinkedPCIndex(limits);
    pairA = pairB = 0n; pairLimit = pairPages = 0;
    stats = counters();
  }
  return {lookup, remember, snapshot, clear};
}
