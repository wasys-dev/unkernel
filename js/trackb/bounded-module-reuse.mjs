// SPDX-License-Identifier: MIT
import {sameBytes} from './same-bytes.mjs';

// The exact-byte cache is deliberately small. The byte budget limits retained
// source snapshots as well as the number of V8 Module objects kept reachable.
const HARD_MAX_ENTRIES = 2048;
const HARD_MAX_BYTES = 8 * 1024 * 1024;
const HARD_MAX_SINGLE_BYTES = 64 * 1024;

// Keys never leave this cache. Native byte order is fine, and a bucket
// match always requires an exact comparison, including the final 0–3 bytes.
function bucketKey(words, bytes, length) {
  let key = 0x811c9dc5 ^ length;
  const count = length >>> 2;
  for (let i = 0; i < count; ++i)
    key = Math.imul(key ^ words[i], 0x01000193);
  for (let i = count * 4; i < length; ++i)
    key = Math.imul(key ^ bytes[i], 0x01000193);
  return key;
}

function matches(entry, words, bytes, length) {
  if (entry.bytes.length !== length) return false;
  const stored = entry.words;
  for (let i = 0; i < stored.length; ++i)
    if (stored[i] !== words[i]) return false;
  for (let i = stored.length * 4; i < length; ++i)
    if (entry.bytes[i] !== bytes[i]) return false;
  return true;
}

function positiveLimit(value, name, hardMax) {
  if (!Number.isSafeInteger(value) || value < 1 || value > hardMax)
    throw new RangeError(`${name} must be an integer from 1 to ${hardMax}`);
  return value;
}

export function createBoundedModuleReuse({
  maxEntries = HARD_MAX_ENTRIES,
  maxBytes = HARD_MAX_BYTES,
  maxSingleBytes = HARD_MAX_SINGLE_BYTES,
  protectHot = false,
} = {}) {
  if (typeof protectHot !== 'boolean') throw new TypeError('protectHot must be a boolean');
  maxEntries = positiveLimit(maxEntries, 'maxEntries', HARD_MAX_ENTRIES);
  maxBytes = positiveLimit(maxBytes, 'maxBytes', HARD_MAX_BYTES);
  maxSingleBytes = positiveLimit(maxSingleBytes, 'maxSingleBytes', HARD_MAX_SINGLE_BYTES);
  if (maxSingleBytes > maxBytes)
    throw new RangeError('maxSingleBytes cannot exceed maxBytes');

  const buckets = new Map();
  const lru = new Map();
  const hot = protectHot ? new Set() : null;
  let hotBytes = 0;
  // Snapshot shared or unaligned input once. Scratch stays local to this
  // synchronous lookup; only misses need storage that outlives the call.
  const scratch = new Uint8Array(maxSingleBytes);
  const words = new Uint32Array(scratch.buffer, 0, maxSingleBytes >>> 2);
  const stats = {
    enabled: true,
    protectHot,
    lookups: 0,
    hits: 0,
    misses: 0,
    constructs: 0,
    constructFailures: 0,
    admissions: 0,
    evictions: 0,
    oversized: 0,
    lookupFailures: 0,
    fullComparisons: 0,
    comparisonBytes: 0,
    entries: 0,
    bytes: 0,
    peakEntries: 0,
    peakBytes: 0,
    maxEntries,
    maxBytes,
    maxSingleBytes,
    clears: 0,
    clearedEntries: 0,
  };

  function touch(entry) {
    if (!hot) {
      lru.delete(entry);
      lru.set(entry, true);
      return;
    }
    // Admit once to probation. A validated repeat earns protected space,
    // leaving at least 1/8 of both budgets available for a changing workload.
    if (lru.delete(entry)) hotBytes += entry.bytes.length;
    else hot.delete(entry);
    hot.add(entry);
    while (hot.size > maxEntries * 7/8 || hotBytes > maxBytes * 7/8) {
      const oldest = hot.values().next().value;
      hot.delete(oldest);
      hotBytes -= oldest.bytes.length;
      lru.set(oldest, true);
    }
  }

  function lookup(input) {
    ++stats.lookups;
    if (!(input instanceof Uint8Array)) throw new TypeError('module bytes must be a Uint8Array');
    const length = input.byteLength;
    if (length > maxSingleBytes) {
      ++stats.misses;
      ++stats.oversized;
      return {cacheable: false, bytes: null};
    }

    try {
      scratch.set(input);
    } catch {
      ++stats.lookupFailures;
      ++stats.misses;
      return {cacheable: false, bytes: null};
    }
    const hash = bucketKey(words, scratch, length);
    const bucket = buckets.get(hash);
    if (bucket) for (const entry of bucket) {
      ++stats.fullComparisons;
      stats.comparisonBytes += length;
      if (!matches(entry, words, scratch, length)) continue;
      ++stats.hits;
      touch(entry);
      return {module: entry.module, cacheable: false, bytes: null};
    }
    ++stats.misses;
    return {hash, cacheable: true, bytes: scratch.slice(0, length)};
  }

  function construct(ticket, fallbackBytes) {
    const bytes = ticket?.bytes ?? fallbackBytes;
    if (!(bytes instanceof Uint8Array)) throw new TypeError('module bytes must be a Uint8Array');
    ++stats.constructs;
    try {
      return new WebAssembly.Module(bytes);
    } catch (error) {
      ++stats.constructFailures;
      throw error;
    }
  }

  function evictOldest() {
    const entry = lru.keys().next().value ?? hot?.values().next().value;
    if (!entry) return false;
    if (!lru.delete(entry)) {
      hot.delete(entry);
      hotBytes -= entry.bytes.length;
    }
    const bucket = buckets.get(entry.hash);
    bucket?.delete(entry);
    if (bucket?.size === 0) buckets.delete(entry.hash);
    --stats.entries;
    stats.bytes -= entry.bytes.byteLength;
    ++stats.evictions;
    return true;
  }

  function publish(ticket, module) {
    if (!ticket?.cacheable || !ticket.bytes || !module) return false;
    const {bytes, hash} = ticket;
    if (bytes.byteLength > maxSingleBytes || bytes.byteLength > maxBytes) {
      ++stats.oversized;
      return false;
    }
    let bucket = buckets.get(hash);
    if (bucket) for (const entry of bucket) {
      ++stats.fullComparisons;
      stats.comparisonBytes += bytes.byteLength;
      if (!sameBytes(entry.bytes, bytes)) continue;
      touch(entry);
      return false;
    }
    while (stats.entries >= maxEntries || stats.bytes + bytes.byteLength > maxBytes)
      if (!evictOldest()) return false;
    bucket = buckets.get(hash);
    if (!bucket) buckets.set(hash, bucket = new Set());
    const entry = {hash, bytes, module,
      words: new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length >>> 2)};
    bucket.add(entry);
    lru.set(entry, true);
    ++stats.entries;
    stats.bytes += bytes.byteLength;
    stats.peakEntries = Math.max(stats.peakEntries, stats.entries);
    stats.peakBytes = Math.max(stats.peakBytes, stats.bytes);
    ++stats.admissions;
    return true;
  }

  function clear() {
    stats.clearedEntries += stats.entries;
    ++stats.clears;
    buckets.clear();
    lru.clear();
    hot?.clear();
    hotBytes = 0;
    scratch.fill(0);
    stats.entries = 0;
    stats.bytes = 0;
  }

  return {
    lookup,
    construct,
    publish,
    clear,
    lookupFailed() { ++stats.lookupFailures; },
    snapshot() { return {...stats}; },
  };
}
