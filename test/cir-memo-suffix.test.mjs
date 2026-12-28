// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {createCirMemo} from '../js/trackb/cir-memo.mjs';

function input(seed, length) {
  return Uint8Array.from({length}, (_, i) => (seed + i * 17) & 255);
}

function cirBytes(pc, seed = 0x5a, length = 48) {
  const cir = new Uint8Array(length);
  cir.set([0x43, 0x49, 0x52, 0x33]);
  const header = new DataView(cir.buffer);
  header.setUint32(4, length, true);
  header.setBigUint64(8, pc, true);
  cir.fill(seed, 16);
  return cir;
}

function remember(memo, pc, bytes) {
  assert.equal(memo.lookup(pc, bytes, 12, 64), null);
  return memo.remember(pc, bytes, 12, 64, {
    cir:cirBytes(pc), consumedBytes:bytes.byteLength, decoded:1,
  });
}

const pageBase = 0x500000n;
const parentPc = pageBase + 0xfe0n;
const parentBytes = input(0x24, 32); // ends exactly at this guest page boundary
const suffixes = [7, 12, 18].map(offset => ({
  pc:parentPc + BigInt(offset),
  bytes:parentBytes.subarray(offset),
}));
const memo = createCirMemo();

assert(remember(memo, parentPc, parentBytes));
for (const suffix of suffixes) assert(remember(memo, suffix.pc, suffix.bytes));
let state = memo.snapshot();
assert.equal(state.entries, 4);
assert.equal(state.suffixReuses, suffixes.length,
  'adjacent same-page snapshots reuse exact suffixes of the first snapshot');
assert.equal(state.inputBackingCount, 1);
assert.equal(state.inputBackingBytes, parentBytes.byteLength,
  'the shared ArrayBuffer is counted once, not once per view');
assert.equal(state.cirBytes, 48 * (suffixes.length + 1));
assert.equal(state.storageBytes, state.inputBackingBytes + state.cirBytes);
const sharedInitial = state;
for (const suffix of suffixes)
  assert.deepEqual(memo.lookup(suffix.pc, suffix.bytes, 12, 64).cir, cirBytes(suffix.pc));

// Replace the earlier PC with changed source bytes. Its old backing remains
// active for the child view; the replacement owns its own backing allocation.
const parentChanged = parentBytes.slice();
parentChanged[3] ^= 0x80;
assert(remember(memo, parentPc, parentChanged));
state = memo.snapshot();
assert.equal(state.entries, 4);
assert.equal(state.inputBackingCount, 2);
assert.equal(state.inputBackingBytes, parentBytes.byteLength * 2,
  'removing a backing owner does not undercount the child-held buffer');
assert.equal(state.cirBytes, 48 * (suffixes.length + 1));
assert.equal(state.storageBytes, state.inputBackingBytes + state.cirBytes);
for (const suffix of suffixes)
  assert.deepEqual(memo.lookup(suffix.pc, suffix.bytes, 12, 64).cir, cirBytes(suffix.pc),
    'each suffix key survives replacement of its original backing owner');

const mismatchMemo = createCirMemo();
assert(remember(mismatchMemo, parentPc, parentBytes));
const changedSuffix = parentBytes.slice(7);
changedSuffix[2] ^= 1;
const mismatchPc = parentPc + 7n;
assert(remember(mismatchMemo, mismatchPc, changedSuffix));
state = mismatchMemo.snapshot();
assert.equal(state.suffixReuses, 0, 'a same-page byte mismatch cannot share the suffix');
assert.equal(state.inputBackingCount, 2);
assert.equal(state.inputBackingBytes, parentBytes.byteLength + changedSuffix.byteLength);
assert.deepEqual(mismatchMemo.lookup(mismatchPc, changedSuffix, 12, 64).cir, cirBytes(mismatchPc));
assert.equal(mismatchMemo.lookup(mismatchPc, parentBytes.subarray(7), 12, 64), null,
  'different complete input bytes are never accepted as a hit');

memo.clear();
state = memo.snapshot();
assert.equal(state.entries, 0);
assert.equal(state.inputBackingCount, 0);
assert.equal(state.inputBackingBytes, 0);
assert.equal(state.cirBytes, 0);
assert.equal(state.storageBytes, 0);

console.log(JSON.stringify({result:'CIR_MEMO_SUFFIX_OK', sharedInitial, cleared:state,
  suffixReuse:suffixes.length, mismatchSuffixReuses:mismatchMemo.snapshot().suffixReuses}));
