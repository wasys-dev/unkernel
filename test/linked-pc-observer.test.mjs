// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createLinkedPCObserver} from '../js/trackb/linked-pc-observer.mjs';

function wasm(tag = 1, size = 9) {
  const bytes = new Uint8Array(size);
  bytes.set([0,97,115,109,1,0,0,0]);
  if (size > 8) bytes[8] = tag;
  return bytes;
}
function record(pc, status = 1, tag = 1, input = Uint8Array.of(1,2,3)) {
  return {pc, input, limit:8, pages:16, wasm:wasm(tag), status, staged:false};
}

test('counts same and different PCs once per record and buckets status pairs', () => {
  const observer = createLinkedPCObserver();
  for (const r of [record(0x1010n), record(0x1010n), record(0x2010n),
                   record(0x3010n, 2, 2), record(0x1010n, 2, 2)])
    assert.equal(observer.record(r), true);
  const s = observer.snapshot();
  assert.equal(s.records, 5);
  assert.equal(s.samePC, 2);
  assert.equal(s.otherPC, 3);
  assert.equal(s.samePCWasmEqual, 1);
  assert.equal(s.otherPCWasmEqual, 2);
  assert.equal(s.samePCBoth1, 1);
  assert.equal(s.otherPCBoth1, 1);
  assert.equal(s.samePCWasmEqualBoth1, 1);
  assert.equal(s.otherPCWasmEqualBoth1, 1);
  assert.equal(s.byStatus[1].records, 3);
  assert.equal(s.byStatus[2].records, 2);
  // Matrices are [current status][prior status], once per prior status.
  assert.equal(s.samePCStatusPairs[2][1], 1);
  assert.equal(s.otherPCStatusPairs[2][1], 2);
  assert.equal(s.otherPCStatusPairs[2][2], 1);
  s.byStatus[1].records = 999;
  s.otherPCStatusPairs[2][1] = 999;
  assert.equal(observer.snapshot().byStatus[1].records, 3);
  assert.equal(observer.snapshot().otherPCStatusPairs[2][1], 2);
});

test('full input, context, offset and Wasm bytes matter despite sampled collisions', () => {
  const observer = createLinkedPCObserver();
  const a = new Uint8Array(128), b = new Uint8Array(128);
  b[1] = 7;
  assert(observer.record(record(0x1030n, 1, 1, a)));
  for (const r of [
    record(0x2030n, 1, 1, b),
    {...record(0x3030n, 1, 1, a), limit:9},
    {...record(0x4030n, 1, 1, a), pages:17},
    record(0x5031n, 1, 1, a),
  ]) assert(observer.record(r));
  assert.equal(observer.snapshot().otherPC, 0);
  assert(observer.record(record(0x6030n, 2, 2, a)));
  assert.equal(observer.snapshot().otherPC, 1);
  assert.equal(observer.snapshot().otherPCWasmEqual, 0);
});

test('takes private copies of Buffer slices and shared views', () => {
  for (const shared of [false, true]) {
    const backing = shared ? new Uint8Array(new SharedArrayBuffer(64)) : Buffer.alloc(64);
    const input = backing.subarray(3,6), module = backing.subarray(12,21);
    input.set([1,2,3]); module.set(wasm());
    const observer = createLinkedPCObserver();
    assert(observer.record({...record(0x1010n), input, wasm:module}));
    backing.fill(255);
    assert(observer.record(record(0x2010n)));
    assert.equal(observer.snapshot().otherPCWasmEqual, 1);
  }
});

test('only accepts successful single-page records with valid context', () => {
  const observer = createLinkedPCObserver();
  assert.equal(observer.record({...record(0x1010n), staged:true}), false);
  for (const r of [
    null, {...record(0x1010n), staged:undefined}, record(-1n),
    record(1n << 47n), record(0x1fffn), {...record(0x1010n), status:6},
    {...record(0x1010n), limit:0}, {...record(0x1010n), pages:NaN},
    {...record(0x1010n), wasm:Uint8Array.of(1,2,3)}, {...record(0x1010n), wasm:new Uint8Array(8)},
  ]) assert.equal(observer.record(r), false);
  const s = observer.snapshot();
  assert.equal(s.records, 0);
  assert.equal(s.stagedSkipped, 1);
  assert.equal(s.invalid, 10);
  observer.clear();
  assert.equal(observer.snapshot().invalid, 0);
});

test('bounds retained payload and collision buckets', () => {
  const observer = createLinkedPCObserver();
  const large = wasm(1, 8 * 1024 * 1024 + 1);
  assert(observer.record({...record(0x1010n), wasm:large}));
  assert(observer.record({...record(0x2020n), wasm:large}));
  let s = observer.snapshot();
  assert.equal(s.entries, 1);
  assert.equal(s.evictions, 1);
  assert(s.bytes <= s.maxBytes);
  assert.equal(s.maxBytes, 16 * 1024 * 1024);
  observer.clear();
  for (let i = 1; i <= 33; ++i) assert(observer.record(record(BigInt(i) * 4096n + 16n)));
  s = observer.snapshot();
  assert.equal(s.entries, 32);
  assert.equal(s.bucketEvictions, 1);
  assert.equal(s.otherPC, 32);
  observer.clear();
  s = observer.snapshot();
  assert.equal(s.bytes, 0);
  assert.equal(s.records, 0);
});
