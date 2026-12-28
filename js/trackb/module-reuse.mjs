// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Wasys contributors
import {sameBytes} from './same-bytes.mjs';

// Witnesses retain exact bytes. Only a second successful installation admits
// a Module in repeat mode; no instance, slot, imports, or guest state is kept.
const MAX_ENTRIES = 8192;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_MODULES = 512;
const MAX_MODULE_BYTES = 4 * 1024 * 1024;
const MAX_BUCKET = 4;
const MAX_GHOST = 4096;
// Conservative experimental thresholds. Both independent constructions must
// exceed the wall-time threshold before a repeated module is retained.
const MIN_TIER_BYTES = 2048;
const MIN_TIER_BUILD_MS = 0.1;

function sizeClass(n) {
  return n < 512 ? 0 : n < MIN_TIER_BYTES ? 1 : n < 8192 ? 2 : 3;
}

function hashBytes(bytes) {
  const length = bytes.byteLength;
  let h = 0x811c9dc5;
  for (let shift = 0; shift < 32; shift += 8)
    h = Math.imul(h ^ ((length >>> shift) & 255), 0x01000193) >>> 0;
  const count = Math.min(64, length);
  for (let i = 0; i < count; ++i) {
    const pos = count === 1 ? 0 : Math.floor(i * (length - 1) / (count - 1));
    h = Math.imul(h ^ bytes[pos] ^ (pos & 255), 0x01000193) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  return (h ^ (h >>> 15)) >>> 0;
}

function owned(bytes) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}
function shared(bytes) {
  return typeof SharedArrayBuffer !== 'undefined' && bytes.buffer instanceof SharedArrayBuffer;
}
function now() {
  return globalThis.performance?.now?.() ?? Date.now();
}

export function createModuleReuse(mode) {
  if (!['observe', 'repeat', 'tiered'].includes(mode)) throw TypeError('invalid module reuse mode');
  const buckets = new Map(), lru = new Map(), modules = new Map(), ghost = new Map();
  const stats = {
    mode, lookups:0, exactRepeats:0, hits:0, misses:0, witnessMisses:0,
    hashCollisions:0, recentEvictionHashCandidates:0, bucketFull:0, oversized:0,
    constructs:0, constructFailures:0, lookupFailures:0, constructMs:0, promotions:0,
    lookupMs:0, instantiations:0, instantiateFailures:0, instantiateMs:0,
    byteComparisons:0, comparisonCandidateBytes:0, smallBypasses:0, cheapBypasses:0,
    sizeClasses:Array.from({length:4}, () => ({lookups:0, repeats:0, constructs:0, constructMs:0})),
    witnessEvictions:0, moduleEvictions:0, entries:0, bytes:0,
    retainedModules:0, retainedBytes:0,
  };
  function dropModule(e, evicted) {
    if (!modules.delete(e)) return;
    e.module = null;
    --stats.retainedModules;
    stats.retainedBytes -= e.bytes.byteLength;
    if (evicted) ++stats.moduleEvictions;
  }
  function rememberGhost(hash) {
    ghost.delete(hash);
    ghost.set(hash, true);
    if (ghost.size > MAX_GHOST) ghost.delete(ghost.keys().next().value);
  }
  function removeWitness(e, evicted) {
    if (!lru.delete(e)) return false;
    dropModule(e, evicted);
    const bucket = buckets.get(e.hash);
    bucket.delete(e);
    if (!bucket.size) buckets.delete(e.hash);
    --stats.entries;
    stats.bytes -= e.bytes.byteLength;
    if (evicted) {
      ++stats.witnessEvictions;
      rememberGhost(e.hash);
    }
    return true;
  }
  function evictWitness() {
    const e = lru.keys().next().value;
    return e ? removeWitness(e, true) : false;
  }
  function equal(a, b) {
    ++stats.byteComparisons;
    // Upper bound on compared bytes, not a count of bytes read by memcmp.
    stats.comparisonCandidateBytes += a.byteLength === b.byteLength ? a.byteLength : 0;
    return sameBytes(a, b);
  }
  function touch(e) {
    lru.delete(e);
    lru.set(e, true);
    if (modules.delete(e)) modules.set(e, true);
  }
  function lookup(input) {
    const start = now();
    try { return lookupImpl(input); }
    finally { stats.lookupMs += Math.max(0, now() - start); }
  }
  function lookupImpl(input) {
    ++stats.lookups;
    const group = stats.sizeClasses[sizeClass(input.byteLength)];
    ++group.lookups;
    // Small modules never incur hashing, copying, or full-byte comparison.
    if (mode === 'tiered' && input.byteLength < MIN_TIER_BYTES) {
      ++stats.smallBypasses;
      ++stats.misses;
      return null;
    }
    if (input.byteLength > MAX_BYTES) {
      ++stats.oversized;
      ++stats.misses;
      return null;
    }
    // A shared source may change while the engine compiles it. The same
    // owned snapshot is used for comparison, construction and admission.
    const bytes = shared(input) ? owned(input) : input;
    const hash = hashBytes(bytes);
    const bucket = buckets.get(hash);
    if (bucket) {
      for (const e of bucket) {
        if (!equal(e.bytes, bytes)) continue;
        touch(e);
        ++stats.exactRepeats;
        ++group.repeats;
        if (e.module) ++stats.hits;
        else ++stats.misses;
        return {entry:e, bytes:e.bytes, module:e.module, hash};
      }
      ++stats.hashCollisions;
    }
    ++stats.witnessMisses;
    ++stats.misses;
    // Hash-only ghost matches are diagnostic candidates, never reuse evidence.
    if (ghost.has(hash)) ++stats.recentEvictionHashCandidates;
    if (bucket && bucket.size >= MAX_BUCKET) {
      ++stats.bucketFull;
      return {entry:null, bytes:shared(input) ? bytes : null, hash, skip:true};
    }
    // Copy before instantiation can invoke any host code.
    return {entry:null, bytes:shared(input) ? bytes : owned(bytes), hash};
  }
  function construct(bytes, ticket) {
    ++stats.constructs;
    const group = stats.sizeClasses[sizeClass(bytes.byteLength)];
    ++group.constructs;
    const start = now();
    try {
      return new WebAssembly.Module(bytes);
    } catch (error) {
      ++stats.constructFailures;
      throw error;
    } finally {
      const elapsed = Math.max(0, now() - start);
      stats.constructMs += elapsed;
      group.constructMs += elapsed;
      if (ticket && mode === 'tiered') ticket.constructMs = elapsed;
    }
  }
  function instantiate(module, instantiateBlock) {
    ++stats.instantiations;
    const start = now();
    try { return instantiateBlock(module); }
    catch (error) { ++stats.instantiateFailures; throw error; }
    finally { stats.instantiateMs += Math.max(0, now() - start); }
  }
  function promote(e, module) {
    const size = e.bytes.byteLength;
    if ((mode !== 'repeat' && mode !== 'tiered') || size > MAX_MODULE_BYTES || e.module) return;
    while (modules.size >= MAX_MODULES || stats.retainedBytes + size > MAX_MODULE_BYTES) {
      const old = modules.keys().next().value;
      if (!old) return;
      dropModule(old, true);
    }
    e.module = module;
    modules.set(e, true);
    ++stats.retainedModules;
    stats.retainedBytes += size;
    ++stats.promotions;
  }
  function publish(ticket, module) {
    if (!ticket || ticket.skip) return;
    const e = ticket.entry;
    if (mode === 'tiered' && !e?.module && !(ticket.constructMs >= MIN_TIER_BUILD_MS)) {
      ++stats.cheapBypasses;
      if (e) removeWitness(e, false);
      return;
    }
    if (e) {
      // Instantiation can call host code. Never resurrect an evicted entry.
      if (lru.has(e)) promote(e, module);
      return;
    }
    const {bytes, hash} = ticket;
    if (!bytes) return;
    while (lru.size >= MAX_ENTRIES || stats.bytes + bytes.byteLength > MAX_BYTES)
      if (!evictWitness()) return;
    // Reacquire the bucket after eviction or a reentrant install.
    let bucket = buckets.get(hash);
    if (bucket) {
      for (const current of bucket) {
        if (equal(current.bytes, bytes)) {
          promote(current, module);
          return;
        }
      }
      if (bucket.size >= MAX_BUCKET) return;
    } else {
      bucket = new Set();
      buckets.set(hash, bucket);
    }
    const entry = {hash, bytes, module:null};
    bucket.add(entry);
    lru.set(entry, true);
    ++stats.entries;
    stats.bytes += bytes.byteLength;
  }
  function clear() {
    buckets.clear();
    lru.clear();
    modules.clear();
    ghost.clear();
    stats.entries = stats.bytes = stats.retainedModules = stats.retainedBytes = 0;
  }
  return {lookup, construct, instantiate, publish, clear, lookupFailed:() => ++stats.lookupFailures,
    snapshot:() => ({...stats, sizeClasses:stats.sizeClasses.map(group => ({...group}))})};
}

// Count outputs of the existing compiler separately from JS Module creation.
// This observes the JS API call (including output adaptation), not just the
// Wasm compiler's internal time. It does not retain output bytes.
export function observeModuleCompiler(compiler) {
  const stats = {calls:0, wasmEmits:0, wasmBytes:0, coldEmits:0, coldBytes:0,
    noWasm:0, throws:0, compileCallMs:0};
  const observed = Object.create(compiler, {compile:{value(...args) {
    ++stats.calls;
    const start = now();
    try {
      const result = compiler.compile(...args);
      if (result?.block instanceof Uint8Array) {
        ++stats.wasmEmits;
        stats.wasmBytes += result.block.byteLength;
      } else ++stats.noWasm;
      if (result?.coldIR instanceof Uint8Array) {
        ++stats.coldEmits;
        stats.coldBytes += result.coldIR.byteLength;
      }
      return result;
    } catch (error) {
      ++stats.throws;
      throw error;
    } finally {
      stats.compileCallMs += Math.max(0, now() - start);
    }
  }}});
  return {compiler:observed, snapshot:() => ({...stats})};
}
