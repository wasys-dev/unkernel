// SPDX-License-Identifier: MIT
// Host-side binder for the multi-slot module installer
// (CONTRACTS_V1.md section 2, backends/wafex/wasm/slot_manager.h).
//
// One binder replaces the single static slot wiring of
// test/wafex/dispatch.mjs: every C slot manager install/release lands here
// with the table index of the slot's trapping stub. Block instantiation
// reuses wafex's instantiateMemoryBlock (runtime/snapshot-block.mjs), which
// is injected by the caller so this module stays independent of the wafex
// package layout. The default binds the strict five-import memory runtime;
// {general: true} opts into the general ExternalMM profile (pure CPU and
// IEEE-754 helpers) and forwards that option to instantiateMemoryBlock.
//
// Import contract enforced here, mirroring slot_manager.h and the stock
// unkernel ABI (CONTRACTS_V1.md v1.1 section 2):
//   kw_host_jit_compile(bytesPtr, len, slot, flags) -> 0 | -1
//     Rejects outside-the-pool, reserved-flags, occupied or externally
//     modified slots without touching the table. Publishes the block's run
//     export at the slot's table index only on success; on compile or
//     instantiation failure the entry keeps or regains its trapping stub
//     and -1 returns.
//   kw_host_jit_free(slot) -> undefined
//     Stock unkernel ABI: void result, never an i32 error code. Restores
//     the trapping stub and drops the live instance. Freeing a pool slot
//     whose instance was already dropped (the real-Linux adapter resets a
//     discarded block's entry immediately and frees the reserved slot at
//     eviction) is an idempotent no-op counted in freeIdempotent. Anything
//     outside the managed pool throws loudly and bumps freeRejects.
//
// wasm64 tables are i64-indexed: every table.get/table.set takes BigInt.

const MAX_MODULE_REUSE_ENTRIES = 4096;
const MAX_MODULE_REUSE_BYTES = 16 * 1024 * 1024;

function moduleBytesHash(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.byteLength; ++i)
    hash = Math.imul(hash ^ bytes[i], 0x01000193) >>> 0;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d) >>> 0;
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x846ca68b) >>> 0;
  hash ^= hash >>> 16;
  return hash >>> 0;
}

function moduleBytesEqual(left, right) {
  if (left.byteLength !== right.byteLength) return false;
  for (let i = 0; i < left.byteLength; ++i) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

// One-call adoption factory for the official CPU backend (C2) and ELF
// runners (Z3): builds the verified table64 multi-slot binder from a kernel
// instance without duplicating any BigInt/index handling. `kernel` is a
// linked WebAssembly.Instance, its exports object, or a zero-argument getter
// returning either (usable before instantiation - the import delegates
// resolve the kernel on their first call). snapshotBlock is wafex's
// runtime/snapshot-block.mjs given as a path, URL or pre-imported module;
// slotFns defaults to the kernel's
// kwfex_slot_capacity()/kwfex_slot_table_fn() pool; memory is required for
// kernels with imported memory (stock unkernel links --import-memory) and
// accepts the WebAssembly.Memory or a zero-argument getter returning it,
// defaulting to exported memory; runtime overrides the
// collectExternalRuntimeExports() auto-collection. Returns stock-ABI
// import overrides plus the binder and its collected runtime.
export async function createWafexHostRuntime(kernel, {general = false, snapshotBlock, slotFns, runtime, memory,
  mem32Table32, tailChaining = false, hoistFastMem = false,
  fastInstantiate = true, validateImports = false, reuseModules = false} = {}) {
  if (mem32Table32 !== undefined && typeof mem32Table32 !== 'boolean')
    throw new TypeError('mem32Table32 must be a boolean when provided');
  if (typeof reuseModules !== 'boolean')
    throw new TypeError('reuseModules must be a boolean when provided');
  const resolveExports = () => {
    const k = typeof kernel === 'function' ? kernel() : kernel;
    if (!k) return null;
    // Accept a linked WebAssembly.Instance or a bare exports object.
    return k.exports && typeof k.exports === 'object' ? k.exports : k;
  };
  let instantiateMemoryBlock = snapshotBlock?.instantiateMemoryBlock;
  const createMemoryBlockInstantiator = snapshotBlock?.createMemoryBlockInstantiator;
  if (typeof instantiateMemoryBlock !== 'function' && snapshotBlock)
    ({instantiateMemoryBlock} = await import(snapshotBlock));
  if (typeof instantiateMemoryBlock !== 'function')
    throw new TypeError('createWafexHostRuntime requires snapshotBlock (path, URL or module) exposing instantiateMemoryBlock');
  let host = null;
  const build = () => {
    if (host) return host;
    const e = resolveExports();
    if (!e) throw Error('kernel instance not attached yet');
    const table = e.__indirect_function_table;
    if (!table || typeof table.get !== 'function' || typeof table.set !== 'function')
      throw Error('kernel is missing __indirect_function_table');
    const table64 = typeof table.length === 'bigint';
    if (mem32Table32 !== undefined && table64 === mem32Table32)
      throw Error(`kernel table width does not match mem32Table32=${mem32Table32}`);
    const fns = slotFns ?? Array.from({length: Number(e.kwfex_slot_capacity())},
                                      (_, i) => e.kwfex_slot_table_fn(i));
    const collected = runtime ? null : collectExternalRuntimeExports(e, {general, tailChaining});
    const mem = typeof memory === 'function' ? memory() : memory;
    host = createSlotHost({table, memory: mem ?? e.memory,
                           runtime: runtime ?? collected.runtime, mem32Table32,
                           instantiateMemoryBlock, createMemoryBlockInstantiator,
                           slotFns: fns, general, tailChaining, hoistFastMem,
                           fastInstantiate, validateImports, reuseModules});
    host.collected = collected;
    return host;
  };
  const delegate = name => (...args) => build().imports[name](...args);
  return {
    // Spread into the stock unkernel import group; void free stays void.
    imports: {kw_host_jit_compile: delegate('kw_host_jit_compile'),
              kw_host_jit_free: delegate('kw_host_jit_free')},
    // A VM that never installed a block has no host slots to release.
    assertShutdown: () => host?.assertShutdown(),
    close: () => host?.close(),
    getHost: build,
    collect: () => build().collected,
    stats: () => host?.stats() ?? {
      installs:0, releases:0, rejects:0, freeRejects:0, freeIdempotent:0,
      ...(reuseModules ? {moduleReuse:{hits:0, misses:0, evictions:0, bytes:0, entries:0}} : {}),
    },
  };
}

// General ExternalMM profile (opt-in {general: true}): strictly ExternalMM
// memory helpers plus pure/stateless CPU & IEEE-754 helpers, mirroring the
// whitelist wafex's AddWasmRuntimeImports emits. Zero HLE, SoftwareMM,
// syscall or thunk host imports; anything else is rejected before
// instantiation and the {general: true} option is forwarded to
// instantiateMemoryBlock.
const STRICT_MEMORY_IMPORTS = new Set([
  'WafexMemoryLoad', 'WafexMemoryStore', 'WafexMemoryAtomic',
  'WafexMemoryLoadVector', 'WafexMemoryStoreVector',
]);
const GENERAL_EXTERNAL_IMPORTS = new Set([
  ...STRICT_MEMORY_IMPORTS,
  'WafexMemoryCAS128', 'WafexMemoryBulkSet', 'WafexMemoryBulkCopy',
  'WafexSSEFloat32', 'WafexSSEFloat64', 'WafexSSEHalfConvert',
  'WafexSSEFMA32', 'WafexSSEFMA64',
  'WafexSoftFloatBinary', 'WafexSoftFloatConvert',
  'WafexSoftFloatFromInteger', 'WafexSoftFloatToInteger',
  'WafexSoftFloatUnary', 'WafexSoftFloatCompare',
  'WafexCPUID', 'WafexXGetBV', 'WafexCycleCounter', 'WafexProcessorID',
  'WafexRandom',
]);

// Extract the approved ExternalMM helper exports from a linked kernel
// instance for the slot binder's `runtime` argument. Fails closed when any
// of the five core memory exports is missing; general-profile extras are
// optional and reported in missingOptional. Nothing outside the approved
// whitelist is ever copied into the returned runtime.
export function collectExternalRuntimeExports(kernelExports, {general = false, tailChaining = false} = {}) {
  if (!kernelExports || typeof kernelExports !== 'object')
    throw new TypeError('collectExternalRuntimeExports requires kernel instance exports');
  const optional = general ?
    [...GENERAL_EXTERNAL_IMPORTS].filter(name => !STRICT_MEMORY_IMPORTS.has(name)) : [];
  const runtime = {}, present = [], missingOptional = [], missing = [];
  for (const name of general ? [...STRICT_MEMORY_IMPORTS, ...optional] : [...STRICT_MEMORY_IMPORTS]) {
    const fn = kernelExports[name];
    if (typeof fn !== 'function') {
      (STRICT_MEMORY_IMPORTS.has(name) ? missing : missingOptional).push(name);
      continue;
    }
    runtime[name] = fn;
    present.push(name);
  }
  if (tailChaining) {
    const table = kernelExports.__indirect_function_table;
    const resolver = kernelExports.WafexResolveTailTarget;
    if (!table || typeof table.get !== 'function' || typeof table.set !== 'function')
      missing.push('__indirect_function_table');
    else {
      runtime.__indirect_function_table = table;
      present.push('__indirect_function_table');
    }
    if (typeof resolver !== 'function')
      missing.push('WafexResolveTailTarget');
    else {
      runtime.WafexResolveTailTarget = resolver;
      present.push('WafexResolveTailTarget');
    }
  }
  if (missing.length)
    throw new Error(`kernel is missing required ExternalMM memory exports: ${missing.join(', ')}`);
  present.sort();
  missingOptional.sort();
  return {runtime, present, missingOptional};
}

export function createSlotHost({table, memory, runtime = {}, instantiateMemoryBlock, createMemoryBlockInstantiator, slotFns,
  general = false, mem32Table32, tailChaining = false, hoistFastMem = false,
  fastInstantiate = true, validateImports = false, reuseModules = false}) {
  if (!table || typeof table.get !== 'function' || typeof table.set !== 'function')
    throw new TypeError('createSlotHost requires the kernel indirect function table');
  if (mem32Table32 !== undefined) {
    if (typeof mem32Table32 !== 'boolean') throw new TypeError('mem32Table32 must be a boolean');
    const table64 = typeof table.length === 'bigint';
    if (table64 === mem32Table32)
      throw new Error(`table width does not match mem32Table32=${mem32Table32}`);
  }
  if (!memory || typeof memory.buffer !== 'object')
    throw new TypeError('createSlotHost requires the guest WebAssembly.Memory');
  if (typeof instantiateMemoryBlock !== 'function')
    throw new TypeError('createSlotHost requires wafex instantiateMemoryBlock');
  if (typeof reuseModules !== 'boolean')
    throw new TypeError('reuseModules must be a boolean when provided');
  if (!Array.isArray(slotFns) || slotFns.length === 0 || !slotFns.every(fn => typeof fn === 'bigint' || Number.isSafeInteger(fn) && fn >= 0))
    throw new TypeError('createSlotHost requires the pool table indices from kwfex_slot_table_fn');
  // Block import limits are validated by WebAssembly instantiation itself.

  // Writes outside the managed pool are rejected: the C manager identifies
  // slots by their trapping stub's table index and never touches anything
  // else, and neither may anyone else through this binder.
  const slotNums = slotFns.map(fn => Number(fn));
  const poolSize = slotNums.length;
  const poolBase = slotNums[0];
  let contiguous = true;
  for (let i = 1; i < poolSize; ++i) {
    if (slotNums[i] !== poolBase + i) { contiguous = false; break; }
  }
  const pool = new Set(slotNums);
  const FASTMEM_IMPORTS = [
    'WafexFastMemLoad8', 'WafexFastMemLoad16', 'WafexFastMemLoad32',
    'WafexFastMemLoad64', 'WafexFastMemLoad128', 'WafexFastMemStore8',
    'WafexFastMemStore16', 'WafexFastMemStore32', 'WafexFastMemStore64',
    'WafexFastMemStore128', 'WafexFastMemProbeReadSpan',
    'WafexFastMemProbeWriteSpan',
  ];
  const instOpts = general ? {
    general: true,
    tailChaining: Boolean(tailChaining),
    hoistFastMem: Boolean(hoistFastMem),
    mem32Table32: Boolean(mem32Table32 ?? (typeof table.length !== 'bigint')),
    fast: Boolean(fastInstantiate),
  } : (fastInstantiate ? {fast: true} : undefined);

  // Pre-bind the reusable {env} instantiator once per host when available,
  // avoiding per-block WeakMap + template-string key + Map lookup overhead.
  const instantiateBlock = (fastInstantiate && typeof createMemoryBlockInstantiator === 'function')
    ? createMemoryBlockInstantiator(memory, runtime, instOpts)
    : (compiled) => instantiateMemoryBlock(compiled, memory, runtime, instOpts);

  // wasm64 kernels carry i64-indexed tables (BigInt keys in the JS API);
  // table32 links take plain Numbers. Probe once per binder and keep every
  // table access on the detected index type so C2/Z3 adopt either shape.
  let tableIs64 = typeof table.length === 'bigint';
  const tblKey = slot => {
    if (tableIs64 === null) {
      try {
        table.get(BigInt(slot));
        tableIs64 = true;
      } catch (err) {
        if (err instanceof TypeError) tableIs64 = false;
        else throw err;
      }
    }
    return tableIs64 ? BigInt(slot) : Number(slot);
  };

  // Fast contiguous storage (zero per-install object allocation and Map churn):
  // V8 retains each published block instance via its funcref in `table`, and
  // restoring the trapping stub releases it cleanly on free.
  const fastKeys = (contiguous && tableIs64)
    ? Array.from({length: poolSize}, (_, i) => BigInt(poolBase + i))
    : null;
  const fastTraps = contiguous ? new Array(poolSize) : null;
  const fastOcc = contiguous ? new Uint8Array(poolSize) : null;
  let fastLiveCount = 0;

  const liveMap = contiguous ? null : new Map();  // fallback: slot -> {compiled, instance, trap}
  const trapsMap = contiguous ? null : new Map(); // fallback: slot -> funcref
  const live = contiguous ? {
    get size() { return fastLiveCount; },
    has(slot) {
      const idx = Number(slot) - poolBase;
      return idx >= 0 && idx < poolSize && fastOcc[idx] !== 0;
    },
    *keys() {
      for (let i = 0; i < poolSize; ++i) if (fastOcc[i]) yield poolBase + i;
    },
  } : liveMap;
  const traps = contiguous ? {
    get size() {
      let c = 0;
      for (let i = 0; i < poolSize; ++i) if (fastTraps[i] !== undefined) ++c;
      return c;
    },
    has(slot) {
      const idx = Number(slot) - poolBase;
      return idx >= 0 && idx < poolSize && fastTraps[idx] !== undefined;
    },
    get(slot) {
      const idx = Number(slot) - poolBase;
      return (idx >= 0 && idx < poolSize) ? fastTraps[idx] : undefined;
    },
  } : trapsMap;

  const errors = [];
  let installs = 0, releases = 0, rejects = 0, freeRejects = 0, freeIdempotent = 0;
  const moduleReuse = reuseModules ? {
    stats: {hits:0, misses:0, evictions:0, bytes:0, entries:0},
    buckets: new Map(),
    lru: new Map(),
  } : null;

  function findReusableModule(bytes) {
    const stats = moduleReuse.stats;
    if (bytes.byteLength > MAX_MODULE_REUSE_BYTES) {
      ++stats.misses;
      return {module:null, bytes:null, hash:null};
    }

    let ownedBytes;
    try {
      ownedBytes = new Uint8Array(bytes.byteLength);
      ownedBytes.set(bytes);
    } catch {
      ++stats.misses;
      return {module:null, bytes:null, hash:null};
    }
    const hash = moduleBytesHash(ownedBytes);
    const bucket = moduleReuse.buckets.get(hash);
    if (bucket) {
      for (const entry of bucket) {
        if (!moduleBytesEqual(entry.bytes, ownedBytes)) continue;
        ++stats.hits;
        moduleReuse.lru.delete(entry);
        moduleReuse.lru.set(entry, true);
        return {module:entry.module, bytes:null, hash, hit:true};
      }
    }
    ++stats.misses;
    return {module:null, bytes:ownedBytes, hash, hit:false};
  }

  function evictOldestModule() {
    const oldest = moduleReuse.lru.keys().next().value;
    if (oldest === undefined) return false;
    moduleReuse.lru.delete(oldest);
    const bucket = moduleReuse.buckets.get(oldest.hash);
    bucket?.delete(oldest);
    if (bucket?.size === 0) moduleReuse.buckets.delete(oldest.hash);
    --moduleReuse.stats.entries;
    moduleReuse.stats.bytes -= oldest.bytes.byteLength;
    ++moduleReuse.stats.evictions;
    return true;
  }

  function rememberReusableModule(bytes, hash, module) {
    if (!moduleReuse || !(bytes instanceof Uint8Array) ||
        bytes.byteLength > MAX_MODULE_REUSE_BYTES) return;
    const bucketBefore = moduleReuse.buckets.get(hash);
    if (bucketBefore) {
      for (const entry of bucketBefore) {
        if (moduleBytesEqual(entry.bytes, bytes)) {
          moduleReuse.lru.delete(entry);
          moduleReuse.lru.set(entry, true);
          return;
        }
      }
    }

    const entry = {hash, bytes, module};
    while (moduleReuse.stats.entries >= MAX_MODULE_REUSE_ENTRIES ||
           moduleReuse.stats.bytes + bytes.byteLength > MAX_MODULE_REUSE_BYTES) {
      if (!evictOldestModule()) return;
    }

    // Evicting the last entry from this hash bucket may have removed it from
    // the map above; reacquire the live bucket after the eviction loop.
    let bucket = moduleReuse.buckets.get(hash);
    const newBucket = !bucket;
    if (!bucket) bucket = new Set();
    try {
      bucket.add(entry);
      if (newBucket) moduleReuse.buckets.set(hash, bucket);
      moduleReuse.lru.set(entry, true);
    } catch {
      bucket.delete(entry);
      if (newBucket) moduleReuse.buckets.delete(hash);
      moduleReuse.lru.delete(entry);
      return;
    }
    ++moduleReuse.stats.entries;
    moduleReuse.stats.bytes += bytes.byteLength;
  }

  function clearReusableModules() {
    if (!moduleReuse) return;
    moduleReuse.buckets.clear();
    moduleReuse.lru.clear();
    moduleReuse.stats.entries = 0;
    moduleReuse.stats.bytes = 0;
  }

  function assertShutdown() {
    if (live.size !== 0)
      throw Error(`residual slot instances at shutdown: ${[...live.keys()].join(',')}`);
    clearReusableModules();
  }

  const trapOf = slot => {
    if (contiguous) {
      const idx = slot - poolBase;
      let t = fastTraps[idx];
      if (t === undefined) {
        t = table.get(fastKeys ? fastKeys[idx] : slot);
        fastTraps[idx] = t;
      }
      return t;
    }
    if (!trapsMap.has(slot)) trapsMap.set(slot, table.get(tblKey(slot)));
    return trapsMap.get(slot);
  };
  const note = err => {
    if (errors.length >= 8) errors.shift();
    errors.push(String(err));
  };

  function kw_host_jit_compile(ptr, len, slot, flags) {
    const slotIdx = Number(slot), ptrIdx = Number(ptr), lenIdx = Number(len);
    const idx = contiguous ? (slotIdx - poolBase) : -1;
    const key = contiguous ? (fastKeys ? fastKeys[idx] : slotIdx) : tblKey(slotIdx);
    let published = false;
    try {
      if (contiguous ? (idx < 0 || idx >= poolSize) : !pool.has(slotIdx))
        throw Error(`table index ${slot} is not a managed slot of the pool`);
      if (flags !== undefined && flags !== 0) throw Error(`unexpected jit flags ${flags}`);
      let trap;
      if (contiguous) {
        trap = fastTraps[idx];
        if (trap === undefined) { trap = table.get(key); fastTraps[idx] = trap; }
        if (fastOcc[idx]) throw Error(`slot ${slotIdx} already occupied`);
        if (table.get(key) !== trap)
          throw Error(`slot ${slotIdx} was modified outside the slot binder`);
      } else {
        trap = trapOf(slotIdx);
        if (liveMap.has(slotIdx)) throw Error(`slot ${slotIdx} already occupied`);
        if (table.get(key) !== trap)
          throw Error(`slot ${slotIdx} was modified outside the slot binder`);
      }
      // Keep direct Uint8Array(buffer, ptr, len) view (measured faster than subarray in C2 W75).
      const bytes = new Uint8Array(memory.buffer, ptrIdx, lenIdx);
      const reuseLookup = moduleReuse ? findReusableModule(bytes) : null;
      const compiled = reuseLookup?.module ??
        new WebAssembly.Module(reuseLookup?.bytes ?? bytes);
      // General profile: enforce the approved helper whitelist here too, so
      // non-approved HLE/SoftwareMM imports never reach instantiation even
      // when the injected instantiateMemoryBlock does not validate.
      if (general && validateImports)
        for (const {module, kind, name} of WebAssembly.Module.imports(compiled))
          if (module === 'env' && kind === 'function' &&
              !GENERAL_EXTERNAL_IMPORTS.has(name) &&
              !(tailChaining && name === 'WafexResolveTailTarget') &&
              !(hoistFastMem && FASTMEM_IMPORTS.includes(name)))
            throw Error(`import env.${name} is not an approved general ExternalMM helper`);
      const instance = instantiateBlock(compiled);
      const run = instance.exports.run;
      if (typeof run !== 'function') throw Error('compiled block has no run export');
      table.set(key, run);
      published = true;
      if (contiguous) {
        fastOcc[idx] = 1;
        ++fastLiveCount;
      } else {
        liveMap.set(slotIdx, {compiled, instance, trap});
      }
      ++installs;
      if (reuseLookup && !reuseLookup.hit && reuseLookup.bytes) {
        try {
          rememberReusableModule(reuseLookup.bytes, reuseLookup.hash, compiled);
        } catch {
          // Cache allocation is an optimization failure, not a block failure.
        }
      }
      return 0;
    } catch (err) {
      // Rollback: the C manager restores the free list itself, so the table
      // entry is the only state to undo. Never touch an entry we did not
      // publish (the occupied and foreign-write rejects above).
      if (published) {
        table.set(key, contiguous ? fastTraps[idx] : trapOf(slotIdx));
      }
      note(err);
      ++rejects;
      return -1;
    }
  }

  function kw_host_jit_free(slot) {
    // Void result per the stock unkernel ABI. The C manager reaches this
    // only for validated pool slots; an index outside the pool is a
    // host-side invariant break, so fail loudly without inventing an
    // error code. Re-freeing a pool slot whose instance is already gone
    // (deferred-release eviction) restores the stub defensively and only
    // counts a diagnostic.
    const slotIdx = Number(slot);
    if (contiguous) {
      const idx = slotIdx - poolBase;
      if (idx < 0 || idx >= poolSize) {
        ++freeRejects;
        const err = Error(`table index ${slot} is not a managed slot of the pool`);
        note(err);
        throw err;
      }
      const key = fastKeys ? fastKeys[idx] : slotIdx;
      let trap = fastTraps[idx];
      if (trap === undefined) { trap = table.get(key); fastTraps[idx] = trap; }
      if (!fastOcc[idx]) {
        ++freeIdempotent;
        if (table.get(key) !== trap) table.set(key, trap);
        return;
      }
      table.set(key, trap);
      fastOcc[idx] = 0;
      --fastLiveCount;
      ++releases;
      return;
    }
    if (!pool.has(slotIdx)) {
      ++freeRejects;
      const err = Error(`table index ${slot} is not a managed slot of the pool`);
      note(err);
      throw err;
    }
    const entry = liveMap.get(slotIdx);
    const key = tblKey(slotIdx);
    if (!entry) {
      ++freeIdempotent;
      if (table.get(key) !== trapOf(slotIdx)) table.set(key, trapOf(slotIdx));
      return;
    }
    table.set(key, entry.trap);
    liveMap.delete(slotIdx);
    ++releases;
  }

  return {
    imports: {kw_host_jit_compile, kw_host_jit_free},
    pool,
    live,
    traps,
    errors,
    general,
    stats: () => ({installs, releases, rejects, freeRejects, freeIdempotent,
      ...(moduleReuse ? {moduleReuse: {...moduleReuse.stats}} : {})}),
    // Zero residual instances and drop cached Modules on process/CPU shutdown.
    assertShutdown,
    close: assertShutdown,
  };
}
