// SPDX-License-Identifier: MIT
import {sameBytes} from './same-bytes.mjs';

const PAGE = 4096;
const MAX_PC = 1n << 47n;
const MAX_BUCKET = 8;

function budget(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(name + ' must be a nonnegative safe integer');
  return value;
}
function uint(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
}
function copy(view) {
  const bytes = new Uint8Array(view.byteLength);
  bytes.set(view); // Buffer.slice() and typed-array subarray() may alias guest memory.
  return bytes;
}
function shared(view) {
  return typeof SharedArrayBuffer !== 'undefined' && view.buffer instanceof SharedArrayBuffer;
}
function keyParts(key) {
  if (!key) return null;
  const {pc, input, limit, pages} = key;
  if (typeof pc !== 'bigint' || pc < 0n || pc >= MAX_PC ||
      !(input instanceof Uint8Array) || !uint(limit) || !uint(pages)) return null;
  const offset = Number(pc & 4095n);
  if (!input.byteLength || input.byteLength > PAGE - offset) return null;
  // Never retain a view. For shared memory compare against one private snapshot.
  return {pc, offset, input:shared(input) ? copy(input) : input, limit, pages};
}

// Bounded sampling only selects a bucket. A match always checks all bytes and
// all context fields. At most MAX_BUCKET entries are compared on any lookup.
function hash(key) {
  const {offset, input, limit, pages} = key;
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
  h ^= h >>> 16;
  return h >>> 0;
}
function matches(entry, key) {
  return entry.offset === key.offset && entry.limit === key.limit &&
    entry.pages === key.pages && sameBytes(entry.input, key.input);
}
function cloneValue(value) {
  return {wasm:copy(value.wasm), decoded:value.decoded, consumed:value.consumed,
    exitOffset:value.exitOffset};
}

// This index is for one fixed compiler configuration in one VM. The caller
// must prove the module is relocatable before remember(), and must perform its
// normal authorization and installation after lookup(). Nothing here changes
// code, grants permission or keeps instances, functions, or guest views.
export function createLinkedPCIndex({maxBytes = 4194304, maxEntries = 2048, fastReject = false} = {}) {
  maxBytes = budget(maxBytes, 'maxBytes');
  maxEntries = budget(maxEntries, 'maxEntries');
  if (typeof fastReject !== 'boolean') throw new TypeError('fastReject must be a boolean');
  // Reference counts, not a lossy bitset: eviction must never hide a live
  // entry. An absent offset is sufficient to reject; hits still compare all
  // bytes, PC, limit and pages in the ordinary index.
  const offsets = fastReject ? new Array(PAGE).fill(0) : null;
  const buckets = new Map(), lru = new Map();
  const stats = {hits:0, misses:0, stores:0, replacements:0, rejections:0,
    evictions:0, bucketDrops:0, comparisons:0, offsetMisses:0, bytes:0, entries:0};

  function remove(entry, evicted) {
    if (!lru.delete(entry)) return false;
    const bucket = buckets.get(entry.hash);
    bucket.delete(entry);
    if (!bucket.size) buckets.delete(entry.hash);
    stats.bytes -= entry.size;
    if (offsets) --offsets[entry.offset];
    --stats.entries;
    if (evicted) ++stats.evictions;
    return true;
  }
  function touch(entry) {
    lru.delete(entry);
    lru.set(entry, true);
  }
  function lookup(key) {
    let parts;
    try { parts = keyParts(key); } catch { parts = null; }
    if (parts) {
      if (offsets && !offsets[parts.offset]) {
        ++stats.offsetMisses;
        ++stats.misses;
        return null;
      }
      const bucket = buckets.get(hash(parts));
      if (bucket) for (const entry of bucket) {
        if (entry.pc === parts.pc) continue;
        ++stats.comparisons;
        if (!matches(entry, parts)) continue;
        // The caller may alter the result without affecting the index.
        let value;
        try { value = cloneValue(entry.value); }
        catch { ++stats.misses; return null; }
        touch(entry);
        ++stats.hits;
        return {sourcePC:entry.pc, value};
      }
    }
    ++stats.misses;
    return null;
  }
  function remember(key, value) {
    let parts;
    try { parts = keyParts(key); } catch { parts = null; }
    if (!parts || !value) { ++stats.rejections; return false; }
    const {wasm, decoded, consumed, exitOffset} = value;
    if (!(wasm instanceof Uint8Array) || !wasm.byteLength ||
        !uint(decoded) || decoded > parts.limit ||
        !uint(consumed) || consumed > parts.input.byteLength ||
        typeof exitOffset !== 'bigint') {
      ++stats.rejections;
      return false;
    }
    const size = parts.input.byteLength + wasm.byteLength;
    if (!maxEntries || size > maxBytes) { ++stats.rejections; return false; }
    const h = hash(parts);
    let bucket = buckets.get(h);
    let previous = null;
    if (bucket) for (const entry of bucket) {
      if (entry.pc === parts.pc && matches(entry, parts)) { previous = entry; break; }
    }
    if (!previous && bucket?.size >= MAX_BUCKET) {
      ++stats.bucketDrops;
      ++stats.rejections;
      return false;
    }
    // Own the precise input and output before publishing anything.
    let inputCopy, valueCopy;
    try {
      inputCopy = copy(parts.input);
      valueCopy = cloneValue({wasm, decoded, consumed, exitOffset});
    } catch {
      ++stats.rejections;
      return false;
    }
    if (previous) { remove(previous, false); ++stats.replacements; }
    while (lru.size >= maxEntries || stats.bytes + size > maxBytes) {
      const oldest = lru.keys().next().value;
      if (!oldest || !remove(oldest, true)) { ++stats.rejections; return false; }
    }
    bucket = buckets.get(h); // Eviction may have removed this bucket.
    if (!bucket) { bucket = new Set(); buckets.set(h, bucket); }
    const entry = {pc:parts.pc, offset:parts.offset, limit:parts.limit, pages:parts.pages,
      input:inputCopy, value:valueCopy, size, hash:h};
    bucket.add(entry);
    if (offsets) ++offsets[entry.offset];
    lru.set(entry, true);
    ++stats.stores;
    ++stats.entries;
    stats.bytes += size;
    return true;
  }
  function clear() {
    buckets.clear();
    lru.clear();
    offsets?.fill(0);
    stats.entries = stats.bytes = 0;
  }
  return {remember, lookup, clear, snapshot:() => ({...stats, maxBytes, maxEntries})};
}
