// SPDX-License-Identifier: MIT
// Copyright 2026 Wasys contributors
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSlotHost} from '../js/trackb/slot_host.mjs';
import {createMemoryBlockInstantiator, instantiateMemoryBlock} from '../js/trackb/snapshot-block.mjs';

const uleb = n => n < 128 ? [n] : [(n & 127) | 128, ...uleb(n >>> 7)];
const section = (id, body) => [id, ...uleb(body.length), ...body];
function block(count, {wrongInit = false, data = false, tail = false, shared = true} = {}) {
  const tableName = new TextEncoder().encode('__indirect_function_table');
  const table = tail ? [3,101,110,118,tableName.length,...tableName,1,0x70,0,0] : [];
  const globals = [count];
  const init = [0x42, 0x80, 0x80, 0x80, 0x80, 0x10];
  const body = [0, 0x42, 0];
  for (let i = 0; i < count; ++i) {
    globals.push(0x7e, 1, ...(wrongInit && i === count - 1 ? [0x42, 0] : init), 11);
    // OR together all differences from the sentinel, then dirty each cell.
    body.push(0x23, i, ...init, 0x85, 0x84, 0x42, 1, 0x24, i);
  }
  body.push(11);
  return Uint8Array.from([
    0,97,115,109,1,0,0,0,
    ...section(1, [1,96,0,1,0x7e]),
    ...section(2, [tail ? 2 : 1,...table,3,101,110,118,6,109,101,109,111,114,121,2,shared ? 3 : 1,1,2]),
    ...section(3, [1,0]),
    ...section(6, globals),
    ...section(7, [1,3,114,117,110,0,0]),
    ...section(10, [1,...uleb(body.length),...body]),
    ...(data ? section(11, [1,0,0x41,0,11,1,42]) : []),
  ]);
}

function bind(bytes, resetMIC, differentTable = false, shared = true) {
  const memory = new WebAssembly.Memory({initial:1,maximum:2,shared});
  const table = new WebAssembly.Table({element:'anyfunc',initial:2});
  const host = createSlotHost({table, memory, slotFns:[0,1], general:true,
    allowModuleReuse:true, allowInstanceReuse:true, resetMIC, tailChaining:true,
    runtime:{__indirect_function_table:differentTable ?
      new WebAssembly.Table({element:'anyfunc',initial:2}) : table},
    createMemoryBlockInstantiator, instantiateMemoryBlock});
  const view = new Uint8Array(memory.buffer, 256, bytes.length);
  return {
    install(slot) {
      view.set(bytes);
      assert.equal(host.imports.kw_host_jit_compile(256, bytes.length, slot, 0), 0);
      view.fill(0);
      return table.get(slot);
    },
    free(slot) { host.imports.kw_host_jit_free(slot); assert.equal(table.get(slot), null); },
    stats: () => host.stats().instanceReuse,
    shutdown:host.assertShutdown,
  };
}

for (const count of [1, 7, 32]) test('reset ' + count + ' private MIC cells only after slot release', () => {
  const host = bind(block(count, {tail:count !== 1}), true);
  for (let i = 0; i < 3; ++i) {
    assert.equal(host.install(0)(), 0n);
    host.free(0);
  }
  assert.equal(host.stats().deferredAudits, 1);
  assert.equal(host.stats().micCandidates, 0);
  const first = host.install(0);
  assert.equal(host.stats().micCandidates, 1);
  assert.equal(first(), 0n);
  const second = host.install(1);
  assert.notEqual(first, second);
  assert.equal(second(), 0n);
  assert.equal(first(), 0x100000001n);
  host.free(0);
  const next = host.install(0);
  assert.equal(first, next);
  assert.equal(next(), 0n);
  assert.equal(second(), 0x100000001n);
  host.free(0);
  host.free(1);
  assert.equal(host.stats().micResetHits, 1);
  assert.equal(host.stats().micFailures, 0);
  host.shutdown();
  assert.equal(host.stats().entries, 0);
});

test('keep cold, disabled, mismatched or initializing instances out of MIC recycling', () => {
  for (const [bytes, flag] of [[block(1), undefined], [block(33), true],
    [block(2, {wrongInit:true}), true], [block(2, {data:true}), true]]) {
    const host = bind(bytes, flag);
    const seen = new Set();
    for (let i = 0; i < 8; ++i) {
      seen.add(host.install(0));
      host.free(0);
    }
    assert.equal(seen.size, 8);
    assert.equal(host.stats().micPromotions, 0);
    host.shutdown();
  }
});

test('a different runtime table must never qualify for the bound-tail exception', () => {
  const host = bind(block(7, {tail:true}), true, true);
  for (let i = 0; i < 8; ++i) {
    assert.equal(host.install(0)(), 0n);
    host.free(0);
  }
  assert.equal(host.stats().micCandidates, 0);
  assert.equal(host.stats().statefulImports, 1);
  host.shutdown();
});

test('an unshared imported memory stays with its own single-CPU host', () => {
  const bytes = block(7, {tail:true, shared:false});
  const a = bind(bytes, true, false, false);
  const b = bind(bytes, true, false, false);
  const seen = new Set();
  for (const host of [a, b]) {
    for (let i = 0; i < 6; ++i) {
      const run = host.install(0);
      assert.equal(run(), 0n);
      if (i >= 3) seen.add(run);
      host.free(0);
    }
    assert.equal(host.stats().micResetHits, 2);
    host.shutdown();
  }
  assert.equal(seen.size, 2);
});
