// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createLinkedPCIndex} from '../js/trackb/linked-pc-index.mjs';

function key(pc, input = Uint8Array.of(1, 2, 3), limit = 8, pages = 16) {
  return {pc, input, limit, pages};
}
function value(tag = 1) {
  return {wasm:Uint8Array.of(0, 97, 115, 109, tag), decoded:2, consumed:3, exitOffset:-12n};
}

test('matches only a different PC with the same offset and complete context', () => {
  const index = createLinkedPCIndex();
  assert.equal(index.remember(key(0x1123n), value()), true);
  assert.equal(index.lookup(key(0x1123n)), null);
  const hit = index.lookup(key(0x2123n));
  assert.deepEqual(hit, {sourcePC:0x1123n, value:value()});
  for (const k of [
    key(0x2124n),
    key(0x2123n, Uint8Array.of(1, 2, 4)),
    key(0x2123n, Uint8Array.of(1, 2)),
    key(0x2123n, undefined, 9),
    key(0x2123n, undefined, 8, 17),
  ]) assert.equal(index.lookup(k), null);
  assert.equal(index.snapshot().hits, 1);
  // A second origin also allows lookup from the first origin.
  assert.equal(index.remember(key(0x2123n), value(2)), true);
  assert.equal(index.lookup(key(0x1123n)).sourcePC, 0x2123n);
});

test('compares all bytes even when sampled hashes collide', () => {
  const index = createLinkedPCIndex();
  const a = new Uint8Array(128), b = new Uint8Array(128);
  b[1] = 1; // Not one of the sampled positions.
  assert.equal(index.remember(key(0x1030n, a), value()), true);
  assert.equal(index.lookup(key(0x2030n, b)), null);
  assert.equal(index.remember(key(0x1030n, b), value(2)), true);
  assert.equal(index.lookup(key(0x2030n, b)).value.wasm.at(-1), 2);
  assert.equal(index.lookup(key(0x2030n, a)).value.wasm.at(-1), 1);
});

test('owns both input and output, including Buffer subarrays and shared views', () => {
  for (const shared of [false, true]) {
    const backing = shared ? new Uint8Array(new SharedArrayBuffer(32)) : Buffer.alloc(32);
    const input = backing.subarray(5, 8);
    const wasm = backing.subarray(12, 17);
    input.set([1, 2, 3]);
    wasm.set([0, 97, 115, 109, 7]);
    const index = createLinkedPCIndex();
    const v = {...value(7), wasm, live:() => { throw Error('must not be retained'); }};
    assert.equal(index.remember({...key(0x1123n, input), extra:backing}, v), true);
    backing.fill(255);
    const result = index.lookup(key(0x2123n));
    assert.deepEqual(result.value.wasm, value(7).wasm);
    assert.deepEqual(Object.keys(result.value).sort(), ['consumed', 'decoded', 'exitOffset', 'wasm']);
    result.value.wasm.fill(0);
    assert.deepEqual(index.lookup(key(0x3123n)).value.wasm, value(7).wasm);
    assert.equal(index.lookup(key(0x2123n, input)), null);
    const snap = index.snapshot();
    snap.entries = 99;
    assert.equal(index.snapshot().entries, 1);
  }
});

test('enforces single-page, canonical address and numeric budgets', () => {
  const index = createLinkedPCIndex();
  for (const k of [
    key(-1n), key(1n << 47n), key(0x1fffn), key(0x1000n, new Uint8Array()),
    key(0x1000n, new Uint8Array(4097)), key(0x1000n, [1, 2, 3]),
    key(0x1000n, undefined, 0), key(0x1000n, undefined, 1.5),
    key(0x1000n, undefined, 8, 0), key(0x1000n, undefined, 8, NaN),
  ]) {
    assert.equal(index.remember(k, value()), false);
    assert.equal(index.lookup(k), null);
  }
  for (const v of [
    {...value(), wasm:new Uint8Array()}, {...value(), decoded:0},
    {...value(), decoded:9}, {...value(), consumed:4},
    {...value(), exitOffset:0}, {...value(), wasm:[1, 2]},
  ]) assert.equal(index.remember(key(0x1000n), v), false);
  assert.equal(index.remember(key(0x1ffdn), value()), true);
  assert.equal(index.lookup(key(0x2ffdn)).sourcePC, 0x1ffdn);
  assert.throws(() => createLinkedPCIndex({maxBytes:-1}), RangeError);
  assert.throws(() => createLinkedPCIndex({maxEntries:1.2}), RangeError);
  assert.equal(createLinkedPCIndex({maxBytes:0}).remember(key(0x1000n), value()), false);
  assert.equal(createLinkedPCIndex({maxEntries:0}).remember(key(0x1000n), value()), false);
});

test('enforces byte and entry bounds, LRU, replacement and clear', () => {
  const index = createLinkedPCIndex({maxBytes:16, maxEntries:3});
  const a = key(0x1001n), b = key(0x1002n), c = key(0x1003n);
  assert.equal(index.remember(a, value(1)), true);
  assert.equal(index.remember(b, value(2)), true);
  assert.equal(index.lookup(key(0x2001n)).sourcePC, a.pc); // Touch A.
  assert.equal(index.remember(c, value(3)), true); // Byte budget evicts B.
  assert.equal(index.lookup(key(0x2002n)), null);
  assert.equal(index.lookup(key(0x2001n)).value.wasm.at(-1), 1);
  assert.equal(index.snapshot().bytes, 16);
  assert.equal(index.snapshot().entries, 2);
  assert.equal(index.snapshot().evictions, 1);
  assert.equal(index.remember(a, value(9)), true);
  assert.equal(index.lookup(key(0x2001n)).value.wasm.at(-1), 9);
  assert.equal(index.snapshot().replacements, 1);
  assert.equal(index.remember(a, {...value(), wasm:new Uint8Array(17)}), false);
  assert.equal(index.lookup(key(0x2001n)).value.wasm.at(-1), 9);
  index.clear();
  assert.equal(index.snapshot().bytes, 0);
  assert.equal(index.snapshot().entries, 0);
  assert.equal(index.lookup(key(0x2001n)), null);

  const single = createLinkedPCIndex({maxBytes:100, maxEntries:1});
  single.remember(a, value());
  single.remember(b, value());
  assert.equal(single.snapshot().entries, 1);
  assert.equal(single.lookup(key(0x2001n)), null);
  assert.equal(single.lookup(key(0x2002n)).sourcePC, b.pc);
});

test('bounds collision buckets and never turns a rejected insert into a hit', () => {
  const index = createLinkedPCIndex();
  for (let i = 1; i <= 8; ++i)
    assert.equal(index.remember(key(BigInt(i) * 4096n + 7n), value(i)), true);
  assert.equal(index.remember(key(9n * 4096n + 7n), value(9)), false);
  assert.equal(index.snapshot().bucketDrops, 1);
  assert.equal(index.snapshot().entries, 8);
  assert.equal(index.lookup(key(9n * 4096n + 7n)).sourcePC, 4096n + 7n);
});
