// SPDX-License-Identifier: MIT
import {sameBytes} from './same-bytes.mjs';

// Experimental VM-local module retention. A sampled fingerprint is only an
// admission hint. Every actual hit compares every byte of an owned copy.
const MIN_BYTES = 2048;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 2048;
const MAX_BUCKET = 4;
const GHOST_SLOTS = 262144;

function fingerprint(bytes) {
  const n = bytes.byteLength;
  let h = Math.imul(0x811c9dc5 ^ n, 0x01000193);
  const count = Math.min(32, n);
  for (let i = 0; i < count; ++i) {
    const pos = count === 1 ? 0 : Math.floor(i * (n - 1) / (count - 1));
    h = Math.imul(h ^ bytes[pos] ^ (pos & 255), 0x01000193);
  }
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = (h ^ (h >>> 15)) >>> 0;
  return h || 1;
}

function copy(bytes) {
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  return owned;
}

function shared(bytes) {
  return typeof SharedArrayBuffer !== 'undefined' && bytes.buffer instanceof SharedArrayBuffer;
}

const now = () => globalThis.performance?.now?.() ?? Date.now();

export function createModuleGhost(mode) {
  if (!['measure','ghost'].includes(mode)) throw new TypeError('invalid module mode');
  const ghost = mode === 'ghost' ? new Uint32Array(GHOST_SLOTS) : null;
  const buckets = new Map();
  const lru = new Map();
  const stats = {mode, lookups:0, hits:0, misses:0, fingerprintRepeats:0,
    fullComparisons:0, comparisonBytes:0, smallBypasses:0, oversized:0,
    admissions:0, evictions:0, bucketBypasses:0, lookupFailures:0,
    constructs:0, constructFailures:0, constructMs:0, instantiations:0,
    instantiateFailures:0, instantiateMs:0, lookupMs:0,
    entries:0, bytes:0, maxEntries:MAX_ENTRIES, maxBytes:MAX_BYTES,
    ghostBytes:ghost?.byteLength ?? 0};
  function equal(a, b) {
    ++stats.fullComparisons;
    if (a.byteLength === b.byteLength) stats.comparisonBytes += a.byteLength;
    return sameBytes(a, b);
  }
  function lookup(input) {
    const start = now();
    try {
      ++stats.lookups;
      if (!ghost || input.byteLength < MIN_BYTES || input.byteLength > MAX_BYTES) {
        if (ghost && input.byteLength < MIN_BYTES) ++stats.smallBypasses;
        if (ghost && input.byteLength > MAX_BYTES) ++stats.oversized;
        ++stats.misses;
        // A shared source can change concurrently; compile an owned snapshot.
        return {bytes:shared(input) ? copy(input) : null};
      }
      const bytes = shared(input) ? copy(input) : input;
      const hash = fingerprint(bytes);
      const bucket = buckets.get(hash);
      if (bucket) for (const e of bucket) {
        if (!equal(e.bytes, bytes)) continue;
        lru.delete(e); lru.set(e, true);
        ++stats.hits;
        return {module:e.module};
      }
      ++stats.misses;
      const repeat = ghost[hash & (GHOST_SLOTS - 1)] === hash;
      if (repeat) ++stats.fingerprintRepeats;
      if (bucket && bucket.size >= MAX_BUCKET) {
        ++stats.bucketBypasses;
        return {bytes:shared(input) ? bytes : null};
      }
      // Only the second observation needs an owned copy for possible
      // publication. Construct from that same copy, never a later guest view.
      return {hash, repeat, bytes:repeat ? copy(bytes) : shared(input) ? bytes : null};
    } finally {
      stats.lookupMs += Math.max(0, now() - start);
    }
  }
  function evict() {
    const e = lru.keys().next().value;
    if (!e) return false;
    lru.delete(e);
    const bucket = buckets.get(e.hash);
    bucket.delete(e);
    if (!bucket.size) buckets.delete(e.hash);
    --stats.entries;
    stats.bytes -= e.bytes.byteLength;
    ++stats.evictions;
    return true;
  }
  function publish(ticket, module) {
    if (!ghost || !ticket || ticket.hash === undefined || ticket.module) return;
    const {hash, repeat, bytes} = ticket;
    ghost[hash & (GHOST_SLOTS - 1)] = hash;
    if (!repeat || !bytes || bytes.byteLength > MAX_BYTES) return;
    // An instantiator can reenter; never publish a duplicate or stale bucket.
    let bucket = buckets.get(hash);
    if (bucket) for (const e of bucket) if (equal(e.bytes, bytes)) return;
    if (bucket && bucket.size >= MAX_BUCKET) return;
    while (lru.size >= MAX_ENTRIES || stats.bytes + bytes.byteLength > MAX_BYTES)
      if (!evict()) return;
    bucket = buckets.get(hash);
    if (!bucket) buckets.set(hash, bucket = new Set());
    const e = {hash, bytes, module};
    bucket.add(e);
    lru.set(e, true);
    ++stats.entries;
    stats.bytes += bytes.byteLength;
    ++stats.admissions;
  }
  function construct(bytes) {
    ++stats.constructs;
    const start = now();
    try { return new WebAssembly.Module(bytes); }
    catch (error) { ++stats.constructFailures; throw error; }
    finally { stats.constructMs += Math.max(0, now() - start); }
  }
  function instantiate(module, fn) {
    ++stats.instantiations;
    const start = now();
    try { return fn(module); }
    catch (error) { ++stats.instantiateFailures; throw error; }
    finally { stats.instantiateMs += Math.max(0, now() - start); }
  }
  function clear() {
    buckets.clear(); lru.clear(); ghost?.fill(0);
    stats.entries = stats.bytes = 0;
  }
  return {lookup, publish, construct, instantiate, clear,
    lookupFailed() { ++stats.lookupFailures; }, snapshot:() => ({...stats})};
}
