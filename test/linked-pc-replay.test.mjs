// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createLinkedPCReplay} from '../js/trackb/linked-pc-replay.mjs';

function key(pc, extra = {}) {
  return {pc, input:Uint8Array.of(1, 2, 3, 4, 5, 6), limit:8, pages:16, ...extra};
}
function value(extra = {}) {
  return {wasm:Uint8Array.of(0,97,115,109,1,0,0,0,0,2,0,7),
    decoded:2, consumed:4, exitOffset:8n, ...extra};
}

test('cold A, relocated B, then A use independent copies', () => {
  const replay = createLinkedPCReplay();
  const a = key(0x1100n), b = key(0x2100n), original = value();
  assert.equal(replay.lookup(a, 64), null);
  assert.equal(replay.remember(a, original), true);
  original.wasm.fill(255);
  a.input.fill(255);
  const hitB = replay.lookup(b, 64);
  assert.deepEqual(hitB, value());
  hitB.wasm.fill(0);
  const hitA = replay.lookup(key(0x1100n), 64);
  assert.deepEqual(hitA, value());
  assert.equal(replay.snapshot().hits, 2);
  assert.equal(replay.snapshot().derivedStores, 1);
  assert.equal(replay.lookup(key(0x1100n), 64).wasm[0], 0);
});

test('changed code, offset, budget or memory page count cannot reuse', () => {
  const replay = createLinkedPCReplay();
  assert(replay.remember(key(0x1100n), value()));
  // Same PC is handled by the ordinary exact-PC cache, not this index.
  assert.equal(replay.lookup(key(0x1100n), 64), null);
  for (const k of [
    key(0x2101n), key(0x2100n, {input:Uint8Array.of(1,2,3,4,5,7)}),
    key(0x2100n, {input:Uint8Array.of(1,2,3,4,5)}),
    key(0x2100n, {limit:9}), key(0x2100n, {pages:17}),
    key(0x2100n, {staged:true}),
  ]) assert.equal(replay.lookup(k, 64), null);
  assert.equal(replay.lookup(key(0x2100n), 11), null);
  assert.equal(replay.snapshot().capacityMisses, 1);
  assert.deepEqual(replay.lookup(key(0x2100n), 12), value());
});

test('rejects invalid extents, options and shared or staged bytes', () => {
  const replay = createLinkedPCReplay();
  for (const k of [
    key(0n), key(-1n), key(1n << 47n), key(0x1ffcn),
    key(0x1100n, {input:new Uint8Array()}),
    key(0x1100n, {input:new Uint8Array(new SharedArrayBuffer(6))}),
    key(0x1100n, {limit:1}), key(0x1100n, {limit:0}),
    key(0x1100n, {pages:0}), key(0x1100n, {pages:1.5}),
    key(0x1100n, {staged:true}),
  ]) {
    assert.equal(replay.remember(k, value()), false);
    assert.equal(replay.lookup(k, 64), null);
  }
  for (const v of [
    value({wasm:Uint8Array.of(0,97,115,109)}),
    value({wasm:Uint8Array.of(0,97,115,109,2,0,0,0)}),
    value({wasm:new Uint8Array(new SharedArrayBuffer(8))}),
    value({decoded:0}), value({decoded:9}), value({decoded:5}),
    value({consumed:0}), value({consumed:7}), value({exitOffset:0n}),
    value({exitOffset:-257n}), value({exitOffset:4095n}), value({exitOffset:8}),
  ]) assert.equal(replay.remember(key(0x1100n), v), false);
  assert.equal(replay.remember(key(0x1100n), value()), true);
  for (const cap of [-1, NaN, 1.5, 0x100000000])
    assert.equal(replay.lookup(key(0x2100n), cap), null);
  assert.equal(replay.snapshot().invalidCapacity, 4);
});

test('checks the exit at the page boundary at both origins', () => {
  const replay = createLinkedPCReplay();
  assert.equal(replay.remember(key(0x1001n), value({exitOffset:-2n})), false);
  assert.equal(replay.remember(key(0x1ffan), value({exitOffset:6n})), false);
  assert.equal(replay.remember(key(0x1001n), value({exitOffset:-1n})), true);
  assert.equal(replay.lookup(key(0x2001n), 64).exitOffset, -1n);
  const high = (1n << 47n) - 6n;
  assert.equal(replay.remember(key(high), value({exitOffset:6n})), false);
});

test('full bytes, not sampled hashes, decide reuse', () => {
  const replay = createLinkedPCReplay();
  const a = new Uint8Array(128), b = new Uint8Array(128);
  b[1] = 1;
  assert(replay.remember(key(0x1100n, {input:a}), value()));
  assert.equal(replay.lookup(key(0x2100n, {input:b}), 64), null);
  assert.deepEqual(replay.lookup(key(0x2100n, {input:a}), 64), value());
});

test('bounds retention, releases on clear, and never shares across instances', () => {
  const replay = createLinkedPCReplay({maxBytes:18, maxEntries:1});
  const other = createLinkedPCReplay();
  assert(replay.remember(key(0x1100n), value()));
  assert.equal(other.lookup(key(0x2100n), 64), null);
  assert.deepEqual(replay.lookup(key(0x2100n), 64), value());
  assert.equal(replay.snapshot().entries, 1);
  assert.equal(replay.snapshot().bytes, 18);
  assert.equal(replay.snapshot().evictions, 1);
  assert.deepEqual(replay.lookup(key(0x1100n), 64), value());
  replay.clear();
  assert.equal(replay.snapshot().entries, 0);
  assert.equal(replay.snapshot().bytes, 0);
  assert.equal(replay.lookup(key(0x2100n), 64), null);
  assert.equal(createLinkedPCReplay({maxBytes:0}).remember(key(0x1100n), value()), false);
  assert.throws(() => createLinkedPCReplay({maxBytes:4194305}), RangeError);
  assert.throws(() => createLinkedPCReplay({maxEntries:2049}), RangeError);
});
