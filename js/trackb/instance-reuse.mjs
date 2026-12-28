// SPDX-License-Identifier: MIT

function readUleb(bytes, state) {
  let value = 0;
  let scale = 1;
  for (let count = 0; count < 8; ++count) {
    if (state.offset >= state.end) throw Error('truncated wasm integer');
    const byte = bytes[state.offset++];
    value += (byte & 0x7f) * scale;
    if (!Number.isSafeInteger(value)) throw Error('oversized wasm integer');
    if ((byte & 0x80) === 0) return value;
    scale *= 128;
  }
  throw Error('invalid wasm integer');
}

function skipBytes(state, count) {
  if (!Number.isSafeInteger(count) || count < 0 || state.offset + count > state.end)
    throw Error('truncated wasm section');
  state.offset += count;
}

function skipName(bytes, state) {
  skipBytes(state, readUleb(bytes, state));
}

function skipSignedLeb(bytes, state) {
  for (let count = 0; count < 10; ++count) {
    if (state.offset >= state.end) throw Error('truncated wasm signed integer');
    if ((bytes[state.offset++] & 0x80) === 0) return;
  }
  throw Error('invalid wasm signed integer');
}

function skipConstExpression(bytes, state) {
  while (state.offset < state.end) {
    const opcode = bytes[state.offset++];
    if (opcode === 0x0b) return;
    if (opcode === 0x41 || opcode === 0x42 || opcode === 0x23 || opcode === 0xd2) {
      skipSignedLeb(bytes, state);
    } else if (opcode === 0x43) skipBytes(state, 4);
    else if (opcode === 0x44) skipBytes(state, 8);
    else if (opcode === 0xd0) skipSignedLeb(bytes, state);
    else throw Error(`unsupported wasm global initializer opcode 0x${opcode.toString(16)}`);
  }
  throw Error('unterminated wasm constant expression');
}

function skipLimits(bytes, state) {
  const flags = readUleb(bytes, state);
  const width64 = (flags & 0x04) !== 0;
  const min = readUleb(bytes, state);
  if (flags & 0x01) readUleb(bytes, state);
  return {shared: (flags & 0x02) !== 0, min, width64};
}

// Instance reuse is safe only when execution has no mutable state owned by an
// instance. Imported guest memory and host functions remain the same objects
// across a slot install; module-private globals, memories, tables, start code,
// and data initializers are rejected conservatively.
export function inspectInstanceReuse(bytes, module, sharedMemory) {
  const result = {
    safe: false,
    reason: 'malformed-or-unsupported',
    importedMemories: 0,
    importedSharedMemories: 0,
    importedGlobals: 0,
    importedMutableGlobals: 0,
    importedTables: 0,
    importedTags: 0,
    definedTables: 0,
    definedMemories: 0,
    definedGlobals: 0,
    mutableGlobals: 0,
    hasStart: false,
    hasElements: false,
    hasData: false,
  };
  try {
    if (!(bytes instanceof Uint8Array) || bytes.length < 8 ||
        bytes[0] !== 0 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d ||
        bytes[4] !== 1 || bytes[5] !== 0 || bytes[6] !== 0 || bytes[7] !== 0)
      throw Error('invalid wasm header');
    const sections = new Map();
    let offset = 8;
    while (offset < bytes.length) {
      const id = bytes[offset++];
      const state = {offset, end: bytes.length};
      const size = readUleb(bytes, state);
      const end = state.offset + size;
      if (end > bytes.length || (id !== 0 && sections.has(id))) throw Error('invalid wasm section boundary');
      if (id !== 0) sections.set(id, {offset: state.offset, end});
      offset = end;
    }

    const imports = sections.get(2);
    if (imports) {
      const state = {...imports};
      const count = readUleb(bytes, state);
      for (let i = 0; i < count; ++i) {
        skipName(bytes, state);
        skipName(bytes, state);
        if (state.offset >= state.end) throw Error('truncated wasm import');
        const kind = bytes[state.offset++];
        if (kind === 0) readUleb(bytes, state);
        else if (kind === 1) {
          skipBytes(state, 1);
          skipLimits(bytes, state);
          ++result.importedTables;
        } else if (kind === 2) {
          const limits = skipLimits(bytes, state);
          ++result.importedMemories;
          if (limits.shared) ++result.importedSharedMemories;
        } else if (kind === 3) {
          skipBytes(state, 1);
          if (state.offset >= state.end) throw Error('truncated wasm global import');
          const mutable = bytes[state.offset++];
          ++result.importedGlobals;
          if (mutable) ++result.importedMutableGlobals;
        } else if (kind === 4) {
          skipBytes(state, 1);
          readUleb(bytes, state);
          ++result.importedTags;
        } else throw Error('unknown wasm import kind');
      }
      if (state.offset !== state.end) throw Error('trailing wasm import bytes');
    }

    const tables = sections.get(4);
    if (tables) result.definedTables = readUleb(bytes, {...tables});
    const memories = sections.get(5);
    if (memories) result.definedMemories = readUleb(bytes, {...memories});
    const globals = sections.get(6);
    if (globals) {
      const state = {...globals};
      result.definedGlobals = readUleb(bytes, state);
      for (let i = 0; i < result.definedGlobals; ++i) {
        skipBytes(state, 1);
        if (state.offset >= state.end) throw Error('truncated wasm global');
        const mutable = bytes[state.offset++];
        if (mutable) ++result.mutableGlobals;
        skipConstExpression(bytes, state);
      }
      if (state.offset !== state.end) throw Error('trailing wasm global bytes');
    }
    result.hasStart = sections.has(8);
    result.hasElements = sections.has(9);
    result.hasData = sections.has(11);

    const importsList = WebAssembly.Module.imports(module);
    if (importsList.some(item => item.kind === 'global' || item.kind === 'table' || item.kind === 'tag')) {
      result.reason = 'stateful-import';
      return result;
    }
    if (importsList.some(item => item.kind !== 'function' && item.kind !== 'memory')) {
      result.reason = 'malformed-or-unsupported';
      return result;
    }
    if (result.importedGlobals || result.importedTables || result.importedTags) {
      result.reason = 'stateful-import';
      return result;
    }
    if (result.mutableGlobals) {
      result.reason = 'mutable-private-global';
      return result;
    }
    if (result.definedTables || result.definedMemories) {
      result.reason = 'private-table-or-memory';
      return result;
    }
    if (result.hasStart || result.hasElements || result.hasData) {
      result.reason = 'initializer-or-private-segment';
      return result;
    }
    if (result.importedMemories > 1 ||
        (result.importedMemories === 1 &&
          (result.importedSharedMemories !== 1 || !sharedMemory))) {
      result.reason = 'memory-import-not-shared';
      return result;
    }
    result.safe = true;
    result.reason = 'stateless-instance';
    return result;
  } catch {
    result.reason = 'malformed-or-unsupported';
    return result;
  }
}

export function createBoundedInstanceReuse({maxEntries = 256} = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 4096)
    throw new RangeError('maxEntries must be an integer from 1 to 4096');
  const idle = new Map();
  const lru = new Map();
  const verdicts = new WeakMap();
  const stats = {
    enabled: true, maxEntries, entries: 0, peakEntries: 0, hits: 0, misses: 0,
    evictions: 0, auditedSafe: 0, skippedUnsafe: 0, mutablePrivateGlobals: 0,
    mutablePrivateGlobalCount: 0, mutableImportedGlobalCount: 0,
    statefulImports: 0, privateTableOrMemory: 0, initializerOrPrivateSegment: 0,
    memoryImportNotShared: 0, malformedOrUnsupported: 0, clears: 0, clearedEntries: 0,
  };

  function verdict(module, bytes, sharedMemory) {
    let state = verdicts.get(module);
    if (!state) {
      state = inspectInstanceReuse(bytes, module, sharedMemory);
      verdicts.set(module, state);
      if (state.safe) ++stats.auditedSafe;
      else {
        ++stats.skippedUnsafe;
        stats.mutablePrivateGlobalCount += state.mutableGlobals;
        stats.mutableImportedGlobalCount += state.importedMutableGlobals;
        const key = state.reason === 'mutable-private-global' ? 'mutablePrivateGlobals'
          : state.reason === 'stateful-import' ? 'statefulImports'
          : state.reason === 'private-table-or-memory' ? 'privateTableOrMemory'
          : state.reason === 'initializer-or-private-segment' ? 'initializerOrPrivateSegment'
          : state.reason === 'memory-import-not-shared' ? 'memoryImportNotShared'
          : 'malformedOrUnsupported';
        ++stats[key];
      }
    }
    return state;
  }

  function acquire(module, bytes, sharedMemory, instantiate) {
    if (typeof instantiate !== 'function') throw new TypeError('instantiate must be a function');
    if (!verdict(module, bytes, sharedMemory).safe) return instantiate(module);
    if (idle.has(module)) {
      const instance = idle.get(module);
      idle.delete(module);
      lru.delete(module);
      --stats.entries;
      ++stats.hits;
      return instance;
    }
    ++stats.misses;
    return instantiate(module);
  }

  function release(module, instance) {
    if (!verdicts.get(module)?.safe || idle.has(module)) return false;
    while (idle.size >= maxEntries) {
      const oldest = lru.keys().next().value;
      if (!oldest) return false;
      idle.delete(oldest);
      lru.delete(oldest);
      --stats.entries;
      ++stats.evictions;
    }
    idle.set(module, instance);
    lru.set(module, true);
    ++stats.entries;
    stats.peakEntries = Math.max(stats.peakEntries, stats.entries);
    return true;
  }

  function clear() {
    stats.clearedEntries += idle.size;
    ++stats.clears;
    idle.clear();
    lru.clear();
    stats.entries = 0;
  }

  return {acquire, release, clear, snapshot: () => ({...stats})};
}
