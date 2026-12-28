// SPDX-License-Identifier: MIT
// Keep one instance per bridge compile profile (probe/readOnly and fixed flags).

const U64_LIMIT = 1n << 64n;
const DEFAULT_MAX_ENTRIES = 2048;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_INPUT_BYTES = 4096;

function validKey(pc, bytes, limit, pages) {
  return typeof pc === 'bigint' && pc >= 0n && pc < U64_LIMIT &&
    bytes instanceof Uint8Array && bytes.byteLength > 0 &&
    bytes.byteLength <= MAX_INPUT_BYTES &&
    Number.isSafeInteger(limit) && limit > 0 && limit <= 256 &&
    Number.isSafeInteger(pages) && pages > 0 && pages <= 262144;
}

function validIdentifier(value, allowEmpty = false) {
  return typeof value === 'string' &&
    (allowEmpty ? value.length <= 47 : value.length > 0 && value.length <= 47) &&
    (allowEmpty && value.length === 0 || /^[A-Za-z0-9_]+$/.test(value));
}

// These reason codes are emitted by the pure exporter when a CIR shape or IR
// operation is unsupported. Contextual failures (page state, faults, budgets,
// malformed metadata) are deliberately excluded.
function isDeterministicIrDecline(reason, opName) {
  if (!validIdentifier(reason) || !validIdentifier(opName, true)) return false;
  if (reason === 'unsupported_call_exit' || reason === 'unsupported_ret_exit')
    return opName === 'ExitFunction';
  if (reason === 'unsupported_ir_op') return opName.length > 0;
  if (reason === 'patchable_exit_unsupported' || reason === 'exit_in_multiblock')
    return opName === 'ExitFunction';
  if (reason === 'non_fprfixed_vec_op' || reason === 'unchecked_vec_var_shift')
    return opName.length > 0;
  return (reason === 'unsupported_alu_op' || reason === 'unsupported_alu_operand') && opName.length > 0;
}

function sameBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function createCirDeclineMemo({
  readOnly = false,
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxBytes = DEFAULT_MAX_BYTES,
} = {}) {
  if (typeof readOnly !== 'boolean') throw new TypeError('readOnly must be boolean');
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1)
    throw new RangeError('maxEntries must be a positive safe integer');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new RangeError('maxBytes must be a positive safe integer');

  // The profile is fixed for the lifetime of this instance. The bridge passes
  // PC/bytes/limit/pages on each call; all other cold-probe flags are fixed by
  // that bridge instance and represented here by the readOnly partition.
  const profile = readOnly ? 'cold-probe-readonly-v1' : 'cold-probe-writable-v1';
  const entries = new Map(); // full BigInt PC -> copied exact key, insertion order is LRU
  let bytesUsed = 0;
  const stats = {
    lookups: 0,
    hits: 0,
    misses: 0,
    invalidKeys: 0,
    rememberCalls: 0,
    stored: 0,
    alreadyPresent: 0,
    uncacheableDeclines: 0,
    overBudgetDeclines: 0,
    replacements: 0,
    evictions: 0,
    clears: 0,
  };

  function remove(pc) {
    const old = entries.get(pc);
    if (old === undefined) return false;
    entries.delete(pc);
    bytesUsed -= old.bytes.byteLength;
    return true;
  }

  function lookup(pc, bytes, limit, pages) {
    stats.lookups++;
    if (!validKey(pc, bytes, limit, pages)) {
      stats.invalidKeys++;
      stats.misses++;
      return false;
    }
    const entry = entries.get(pc);
    if (!entry || entry.profile !== profile || entry.limit !== limit ||
        entry.pages !== pages || !sameBytes(entry.bytes, bytes)) {
      stats.misses++;
      return false;
    }
    // Refresh recency without changing the PC/key contents.
    entries.delete(pc);
    entries.set(pc, entry);
    stats.hits++;
    return true;
  }

  function remember(pc, bytes, limit, pages, rejectReason, rejectOpName = '') {
    stats.rememberCalls++;
    if (!validKey(pc, bytes, limit, pages) ||
        !isDeterministicIrDecline(rejectReason, rejectOpName)) {
      stats.uncacheableDeclines++;
      return false;
    }

    const old = entries.get(pc);
    if (old && old.profile === profile && old.limit === limit && old.pages === pages &&
        sameBytes(old.bytes, bytes)) {
      entries.delete(pc);
      entries.set(pc, old);
      stats.alreadyPresent++;
      return true;
    }

    if (bytes.byteLength > maxBytes) {
      stats.overBudgetDeclines++;
      return false;
    }
    const copiedBytes = Uint8Array.from(bytes);
    if (old) {
      remove(pc);
      stats.replacements++;
    }
    while (entries.size >= maxEntries || bytesUsed + copiedBytes.byteLength > maxBytes) {
      const oldestPC = entries.keys().next().value;
      if (oldestPC === undefined) break;
      remove(oldestPC);
      stats.evictions++;
    }
    entries.set(pc, {profile, bytes:copiedBytes, limit, pages});
    bytesUsed += copiedBytes.byteLength;
    stats.stored++;
    return true;
  }

  function clear() {
    const removed = entries.size;
    entries.clear();
    bytesUsed = 0;
    stats.clears++;
    return removed;
  }

  function snapshot() {
    return Object.freeze({
      profile,
      entries:entries.size,
      bytes:bytesUsed,
      maxEntries,
      maxBytes,
      ...stats,
    });
  }

  return Object.freeze({lookup, remember, clear, snapshot});
}
