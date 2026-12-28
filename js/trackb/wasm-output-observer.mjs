// SPDX-License-Identifier: MIT
// CI diagnostic only. No observed result is ever returned to the compiler or
// installer. All equality checks are exact; hashes only select candidates.
const DEFAULT_BYTES = 32 * 1024 * 1024;
const DEFAULT_ENTRIES = 16384;

function hash(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; ++i) h = Math.imul(h ^ bytes[i], 0x01000193) >>> 0;
  return h;
}
function equal(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; ++i) if (a[i] !== b[i]) return false;
  return true;
}
function add(map, key, item) {
  let bucket = map.get(key);
  if (!bucket) map.set(key, bucket = new Set());
  bucket.add(item);
}
function remove(map, key, item) {
  const bucket = map.get(key);
  bucket.delete(item);
  if (!bucket.size) map.delete(key);
}

export function createWasmOutputObserver({maxBytes = DEFAULT_BYTES, maxEntries = DEFAULT_ENTRIES} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxEntries) || maxEntries < 1)
    throw new TypeError('invalid observer limits');
  const keys = new Map(), outputs = new Map(), pcs = new Map(), lru = new Map();
  const stats = {records:0, firstKeys:0, firstPCKeys:0, samePCNewKeys:0, sameKeyRecompiles:0,
    samePCSameModule:0, crossPCSameModule:0, newModules:0, keyOutputConflicts:0,
    dropped:0, evictions:0, entries:0, bytes:0, maxBytes, maxEntries};
  function evict() {
    const entry = lru.keys().next().value;
    if (!entry) return false;
    lru.delete(entry);
    remove(keys, entry.keyHash, entry);
    const pcRefs = pcs.get(entry.pc) - 1;
    if (pcRefs) pcs.set(entry.pc, pcRefs); else pcs.delete(entry.pc);
    const group = entry.group;
    const groupPCRefs = group.pcs.get(entry.pc) - 1;
    if (groupPCRefs) group.pcs.set(entry.pc, groupPCRefs); else group.pcs.delete(entry.pc);
    stats.bytes -= entry.input.length + (entry.stage?.bytes.length ?? 0);
    if (--group.refs === 0) {
      remove(outputs, group.hash, group);
      stats.bytes -= group.bytes.length;
    }
    --stats.entries;
    ++stats.evictions;
    return true;
  }
  function findOutput(h, bytes) {
    const bucket = outputs.get(h);
    if (bucket) for (const group of bucket) if (equal(group.bytes, bytes)) return group;
    return null;
  }
  return {
    // stage is null or {base: bigint, bytes: Uint8Array}; flags is the complete
    // per-call option bitset in this compiler instance. Only real Wasm outputs
    // are passed here, never replayed outputs or declined probes.
    record({pc, input, limit, pages, flags, stage = null, wasm}) {
      ++stats.records;
      if (typeof pc !== 'bigint' || !(input instanceof Uint8Array) ||
          !(wasm instanceof Uint8Array) || !wasm.length || input.length > 4096 ||
          (stage && (typeof stage.base !== 'bigint' || !(stage.bytes instanceof Uint8Array) ||
            stage.bytes.length > 4096))) {
        ++stats.dropped; return;
      }
      const stageBytes = stage?.bytes.length ?? 0;
      // Reserve space for a distinct output even if it might already exist.
      const maxNewBytes = input.length + stageBytes + wasm.length;
      if (maxNewBytes > maxBytes) { ++stats.dropped; return; }
      const keyHash = [pc, limit, pages, flags, hash(input),
        stage ? stage.base : '-', stage ? hash(stage.bytes) : '-'].join(':');
      let entry = null;
      const bucket = keys.get(keyHash);
      if (bucket) for (const candidate of bucket) {
        if (candidate.pc === pc && candidate.limit === limit && candidate.pages === pages &&
            candidate.flags === flags && equal(candidate.input, input) &&
            ((!candidate.stage && !stage) || (candidate.stage && stage &&
              candidate.stage.base === stage.base && equal(candidate.stage.bytes, stage.bytes)))) {
          entry = candidate; break;
        }
      }
      const outHash = hash(wasm);
      let group = findOutput(outHash, wasm);
      if (group) {
        const atPC = group.pcs.get(pc) ?? 0;
        if (atPC) ++stats.samePCSameModule;
        if (group.refs > atPC) ++stats.crossPCSameModule;
      } else ++stats.newModules;
      if (entry) {
        ++stats.sameKeyRecompiles;
        if (entry.group !== group) ++stats.keyOutputConflicts;
        lru.delete(entry); lru.set(entry, true);
        return;
      }
      ++stats.firstKeys;
      if (pcs.has(pc)) ++stats.samePCNewKeys; else ++stats.firstPCKeys;
      while (stats.entries >= maxEntries || stats.bytes + maxNewBytes > maxBytes)
        if (!evict()) break;
      // Eviction may have removed the matching output group.
      group = findOutput(outHash, wasm);
      if (!group) {
        group = {hash:outHash, bytes:new Uint8Array(wasm), refs:0, pcs:new Map()};
        add(outputs, outHash, group);
        stats.bytes += group.bytes.length;
      }
      entry = {keyHash, pc, limit, pages, flags, input:new Uint8Array(input),
        stage:stage ? {base:stage.base, bytes:new Uint8Array(stage.bytes)} : null, group};
      add(keys, keyHash, entry);
      lru.set(entry, true);
      pcs.set(pc, (pcs.get(pc) ?? 0) + 1);
      group.pcs.set(pc, (group.pcs.get(pc) ?? 0) + 1);
      ++group.refs;
      ++stats.entries;
      stats.bytes += input.length + stageBytes;
    },
    snapshot() { return {...stats}; },
    clear() {
      keys.clear(); outputs.clear(); pcs.clear(); lru.clear();
      stats.entries = 0; stats.bytes = 0;
    },
  };
}
