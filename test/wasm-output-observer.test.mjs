// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createWasmOutputObserver} from '../js/trackb/wasm-output-observer.mjs';

const bytes = (...x) => Uint8Array.of(...x);
const item = (pc, overrides = {}) => ({pc, input:bytes(1,2), limit:64, pages:128,
  flags:7, wasm:bytes(0,97,115,109,3), ...overrides});

test('distinguishes exact keys, changed keys at the same PC and cross-PC output', () => {
  const o = createWasmOutputObserver();
  o.record(item(0x1000n));
  o.record(item(0x1000n));
  o.record(item(0x1000n, {input:bytes(1,3)}));
  o.record(item(0x2000n));
  o.record(item(0x2000n, {wasm:bytes(0,97,115,109,9)}));
  const s = o.snapshot();
  assert.equal(s.records, 5);
  assert.equal(s.firstKeys, 3);
  assert.equal(s.firstPCKeys, 2);
  assert.equal(s.samePCNewKeys, 1);
  assert.equal(s.sameKeyRecompiles, 2);
  assert.equal(s.samePCSameModule, 2);
  assert.equal(s.crossPCSameModule, 1);
  assert.equal(s.newModules, 2);
  assert.equal(s.keyOutputConflicts, 1);
});

test('all compiler options and staged page bytes participate in key equality', () => {
  const o = createWasmOutputObserver();
  const stage = {base:0x3000n, bytes:bytes(5,6)};
  o.record(item(1n, {stage}));
  o.record(item(1n, {stage:{base:0x3000n, bytes:bytes(5,6)}}));
  stage.bytes[0] = 9; // the retained bytes must not alias the caller
  o.record(item(1n, {stage}));
  o.record(item(1n, {stage:{base:0x4000n, bytes:bytes(5,6)}}));
  o.record(item(1n, {stage:{base:0x3000n, bytes:bytes(5,6)}, limit:32}));
  o.record(item(1n, {stage:{base:0x3000n, bytes:bytes(5,6)}, pages:129}));
  o.record(item(1n, {stage:{base:0x3000n, bytes:bytes(5,6)}, flags:8}));
  assert.equal(o.snapshot().sameKeyRecompiles, 1);
  assert.equal(o.snapshot().samePCNewKeys, 5);
});

test('bounded retention owns Buffer views and reports evictions and drops', () => {
  const o = createWasmOutputObserver({maxBytes:16, maxEntries:2});
  const input = Buffer.from([1,2]), wasm = Buffer.from([0,97,115,109,3]);
  o.record(item(1n, {input, wasm}));
  input.fill(8); wasm.fill(8);
  o.record(item(1n));
  assert.equal(o.snapshot().sameKeyRecompiles, 1);
  o.record(item(2n, {input:bytes(8,9), wasm:bytes(0,97,115,109,4)}));
  o.record(item(3n, {input:bytes(7,9), wasm:bytes(0,97,115,109,5)}));
  o.record(item(4n, {wasm:new Uint8Array(32)}));
  const s = o.snapshot();
  assert(s.bytes <= 16 && s.entries <= 2 && s.evictions > 0 && s.dropped === 1);
  o.clear();
  assert.equal(o.snapshot().bytes, 0);
  assert.equal(o.snapshot().entries, 0);
});

test('the independent 32 MiB linked budget keeps the default unchanged', async () => {
  const {createLinkedMemo} = await import('../js/trackb/linked-memo.mjs');
  const imports = {compile_snapshot() { return 0; }};
  const memory = () => new WebAssembly.Memory({initial:1});
  assert.equal(createLinkedMemo(imports, memory).snapshot.maxPayloadBytes, 8 * 1024 * 1024);
  assert.equal(createLinkedMemo(imports, memory, {budgetMiB:32}).snapshot.maxPayloadBytes, 32 * 1024 * 1024);
  assert.throws(() => createLinkedMemo(imports, memory, {budgetMiB:16}), TypeError);
});
