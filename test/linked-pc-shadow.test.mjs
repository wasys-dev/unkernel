// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createLinkedPCShadow} from '../js/trackb/linked-pc-shadow.mjs';

function key(pc, extra = {}) {
  return {pc, input:Uint8Array.of(1, 2, 3), limit:8, pages:16, ...extra};
}
function value(extra = {}) {
  return {wasm:Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0), decoded:2,
    consumed:3, exitOffset:-4n, ...extra};
}

test('compares independent results across PCs and preserves originals on mismatch', () => {
  const shadow = createLinkedPCShadow();
  assert.equal(shadow.compare(key(0x1010n), value()), false);
  const bad = value({wasm:Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 1),
    decoded:1, consumed:2, exitOffset:4n});
  assert.throws(() => shadow.compare(key(0x2010n), bad), error =>
    error.code === 'LINKED_PC_SHADOW_MISMATCH' &&
      error.message.includes('wasm, decoded, consumed, exitOffset'));
  assert.equal(shadow.snapshot().entries, 1);
  // The failed compilation result was not published.
  assert.equal(shadow.compare(key(0x2010n), value()), true);
  assert.throws(() => shadow.compare(key(0x1010n), bad),
    {code:'LINKED_PC_SHADOW_MISMATCH'});
  assert.equal(shadow.compare(key(0x1010n), value()), true);
  const s = shadow.snapshot();
  assert.equal(s.calls, 5);
  assert.equal(s.hits, 4);
  assert.equal(s.matches, 2);
  assert.equal(s.mismatches, 2);
  assert.equal(s.misses, 1);
  assert.deepEqual(s.mismatchFields, {wasm:2, decoded:2, consumed:2, exitOffset:2});
  s.mismatchFields.wasm = 99;
  assert.equal(shadow.snapshot().mismatchFields.wasm, 2);
});

test('different inputs, offsets and options never compare', () => {
  const shadow = createLinkedPCShadow();
  assert.equal(shadow.compare(key(0x1010n), value()), false);
  for (const k of [
    key(0x2011n), key(0x3010n, {input:Uint8Array.of(1, 2, 4)}),
    key(0x4010n, {limit:9}), key(0x5010n, {pages:17}),
  ]) assert.equal(shadow.compare(k, value({exitOffset:10n})), false);
  assert.equal(shadow.snapshot().hits, 0);
  assert.equal(shadow.compare(key(0x6010n), value()), true);
});

test('takes private copies and returns only a boolean', () => {
  for (const shared of [false, true]) {
    const backing = shared ? new Uint8Array(new SharedArrayBuffer(64)) : Buffer.alloc(64);
    const input = backing.subarray(3, 6), wasm = backing.subarray(12, 20);
    input.set([1, 2, 3]); wasm.set(value().wasm);
    const shadow = createLinkedPCShadow();
    assert.equal(shadow.compare(key(0x1010n, {input}), value({wasm})), false);
    backing.fill(255);
    assert.equal(shadow.compare(key(0x2010n), value()), true);
  }
});

test('bounds retention, rejects malformed inputs, and resets counters', () => {
  const shadow = createLinkedPCShadow({maxBytes:11, maxEntries:1});
  assert.equal(shadow.compare(key(0x1010n), value()), false);
  assert.equal(shadow.compare(key(0x2010n), value()), true);
  assert.equal(shadow.snapshot().entries, 1);
  assert(shadow.snapshot().bytes <= 11);
  assert.equal(shadow.snapshot().evictions, 1);
  assert.throws(() => shadow.compare(key(0x1fffn), value()), TypeError);
  assert.throws(() => shadow.compare(key(0x1010n), value({decoded:9})), TypeError);
  assert.equal(shadow.snapshot().invalid, 2);
  shadow.clear();
  assert.equal(shadow.snapshot().calls, 0);
  assert.equal(shadow.snapshot().entries, 0);
  const disabled = createLinkedPCShadow({maxBytes:0, maxEntries:0});
  assert.equal(disabled.compare(key(0x1010n), value()), false);
  assert.equal(disabled.snapshot().unretained, 1);
  assert.equal(disabled.snapshot().bytes, 0);
});

test('a repeated compile at the same PC cannot replace a different result', () => {
  const shadow = createLinkedPCShadow();
  assert.equal(shadow.compare(key(0x1010n), value()), false);
  assert.equal(shadow.compare(key(0x1010n), value()), false);
  assert.throws(() => shadow.compare(key(0x1010n), value({exitOffset:9n})),
    {code:'LINKED_PC_SHADOW_MISMATCH'});
  assert.equal(shadow.compare(key(0x2010n), value()), true);
  const s = shadow.snapshot();
  assert.equal(s.samePCChecks, 2);
  assert.equal(s.samePCMatches, 1);
  assert.equal(s.mismatches, 1);
  assert.equal(s.mismatchFields.exitOffset, 1);
});
