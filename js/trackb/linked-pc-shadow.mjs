// SPDX-License-Identifier: MIT
import {createLinkedPCIndex} from './linked-pc-index.mjs';
import {sameBytes} from './same-bytes.mjs';

const MAX_PC = 1n << 47n;
function uint(n) { return Number.isSafeInteger(n) && n > 0 && n <= 0xffffffff; }
function stable(bytes) {
  if (typeof SharedArrayBuffer === 'undefined' || !(bytes.buffer instanceof SharedArrayBuffer))
    return bytes;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}
function counters() {
  return {calls:0, hits:0, matches:0, misses:0, samePCChecks:0, samePCMatches:0,
    mismatches:0, invalid:0, unretained:0,
    mismatchFields:{wasm:0, decoded:0, consumed:0, exitOffset:0}};
}
function normalize(key, value, maxBytes) {
  const {pc, input, limit, pages} = key ?? {};
  const {wasm, decoded, consumed, exitOffset} = value ?? {};
  if (typeof pc !== 'bigint' || pc < 0n || pc >= MAX_PC ||
      !(input instanceof Uint8Array) || !input.byteLength ||
      input.byteLength > 4096 - Number(pc & 4095n) ||
      !uint(limit) || !uint(pages) || !(wasm instanceof Uint8Array) || !wasm.byteLength ||
      !uint(decoded) || decoded > limit || !uint(consumed) || consumed > input.byteLength ||
      typeof exitOffset !== 'bigint') throw new TypeError('invalid linked PC shadow record');
  // An oversized output cannot be retained. It can still mismatch a
  // smaller stored output by length without copying a shared buffer.
  const output = input.byteLength + wasm.byteLength <= maxBytes ? stable(wasm) : wasm;
  return {key:{pc, input:stable(input), limit, pages},
    value:{wasm:output, decoded, consumed, exitOffset}};
}

// Diagnostic only: compare independently compiled outputs. The caller proves
// eligibility and compiles the new address first. No code, instance, authority,
// or source address is returned for execution. true means a cross-PC match;
// false means no cross-PC witness was available.
export function createLinkedPCShadow({maxBytes = 4194304, maxEntries = 2048} = {}) {
  const limits = {maxBytes, maxEntries};
  let index = createLinkedPCIndex(limits), stats = counters();

  function compare(key, value) {
    ++stats.calls;
    let current;
    try { current = normalize(key, value, maxBytes); }
    catch (error) { ++stats.invalid; throw error; }
    let hit = index.lookup(current.key);
    const crossPC = !!hit;
    if (crossPC) ++stats.hits;
    else {
      ++stats.misses;
      // The index normally excludes the same PC. With no cross-PC hit,
      // probe the other page at this offset to find an existing record at
      // the *actual* PC. Accept only that exact sourcePC. This probe is
      // diagnostic and never establishes a relocated match.
      const probe = index.lookup({...current.key, pc:current.key.pc ^ 4096n});
      if (probe?.sourcePC === current.key.pc) {
        hit = probe;
        ++stats.samePCChecks;
      } else {
        if (!index.remember(current.key, current.value)) ++stats.unretained;
        return false;
      }
    }

    const a = hit.value, b = current.value;
    const different = [];
    if (!sameBytes(a.wasm, b.wasm)) different.push('wasm');
    for (const field of ['decoded', 'consumed', 'exitOffset'])
      if (a[field] !== b[field]) different.push(field);
    if (different.length) {
      ++stats.mismatches;
      for (const field of different) ++stats.mismatchFields[field];
      const error = new Error('linked PC shadow mismatch: ' + different.join(', '));
      error.code = 'LINKED_PC_SHADOW_MISMATCH';
      // Never publish the independently compiled result on a mismatch.
      throw error;
    }

    if (!crossPC) {
      ++stats.samePCMatches;
      return false;
    }
    ++stats.matches;
    // Retaining a second origin allows the first PC to be checked against it
    // on a later call. The index bounds all retained payload and entries.
    if (!index.remember(current.key, current.value)) ++stats.unretained;
    return true;
  }

  function snapshot() {
    const s = index.snapshot();
    return {...stats, mismatchFields:{...stats.mismatchFields},
      entries:s.entries, bytes:s.bytes, maxBytes:s.maxBytes, maxEntries:s.maxEntries,
      evictions:s.evictions, bucketDrops:s.bucketDrops};
  }
  function clear() {
    index.clear();
    index = createLinkedPCIndex(limits);
    stats = counters();
  }
  return {compare, snapshot, clear};
}
