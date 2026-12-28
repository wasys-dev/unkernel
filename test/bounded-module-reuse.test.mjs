// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createBoundedModuleReuse} from '../js/trackb/bounded-module-reuse.mjs';
import {inspectInstanceReuse} from '../js/trackb/instance-reuse.mjs';
import {createSlotHost} from '../js/trackb/slot_host.mjs';

const core = Uint8Array.from([
  0,97,115,109,1,0,0,0, 1,4,1,96,0,0, 3,2,1,0,
  7,7,1,3,114,117,110,0,0, 10,4,1,2,0,11,
]);
const stateful = Uint8Array.from([
  0,97,115,109,1,0,0,0,
  1,4,1,96,0,0,
  3,2,1,0,
  6,6,1,0x7f,1,0x41,0,0x0b,
  7,7,1,3,114,117,110,0,0,
  10,4,1,2,0,0x0b,
]);
const sharedMemoryBlock = Uint8Array.from([
  0,97,115,109,1,0,0,0,
  1,4,1,96,0,0,
  2,16,1,3,101,110,118,6,109,101,109,111,114,121,2,7,1,2,
  3,2,1,0,
  7,7,1,3,114,117,110,0,0,
  10,4,1,2,0,0x0b,
]);
function withCustomByte(value) {
  const bytes = new Uint8Array(core.length + 4);
  bytes.set(core);
  bytes.set([0, 2, 0, value], core.length);
  assert(WebAssembly.validate(bytes));
  return bytes;
}

function makeSlotHost(allowModuleReuse = true) {
  const memory = new WebAssembly.Memory({initial: 1});
  const trap = () => {};
  const table = {length: 1, value: trap,
    get() { return this.value; }, set(_, value) { this.value = value; }};
  const host = createSlotHost({table, memory, slotFns: [0], allowModuleReuse,
    instantiateMemoryBlock(module) { return new WebAssembly.Instance(module); }});
  return {host, memory, table, trap};
}

test('reuses only an exact byte match and compiles a one-byte mutation anew', () => {
  const {host, memory, table, trap} = makeSlotHost();
  const firstBytes = withCustomByte(1);
  const changedBytes = withCustomByte(2); // Exactly one byte differs at the same guest address.
  const input = new Uint8Array(memory.buffer, 128, firstBytes.byteLength);
  input.set(firstBytes);
  const installAndFree = () => {
    assert.equal(host.imports.kw_host_jit_compile(128, input.byteLength, 0, 0), 0);
    assert.notEqual(table.get(0), trap);
    host.imports.kw_host_jit_free(0);
    assert.equal(table.get(0), trap);
  };

  installAndFree();
  installAndFree();
  let stats = host.stats().boundedModuleReuse;
  assert.equal(stats.constructs, 1, 'the exact repeat calls new WebAssembly.Module once');
  assert.equal(stats.hits, 1);

  input.set(changedBytes);
  installAndFree();
  stats = host.stats().boundedModuleReuse;
  assert.equal(stats.constructs, 2, 'one changed byte forces a fresh WebAssembly.Module');
  assert.equal(stats.hits, 1);
  assert.equal(stats.misses, 2);

  host.assertShutdown();
  const closed = host.stats();
  assert.equal(closed.activeSlots, 0);
  assert.equal(closed.installs, closed.releases);
  assert.equal(closed.boundedModuleReuse.entries, 0);
  assert.equal(closed.boundedModuleReuse.bytes, 0);
  assert.equal(closed.boundedModuleReuse.clears, 1);
  assert.equal(closed.boundedModuleReuse.clearedEntries, 2);
});

test('LRU eviction enforces both configured caps and refreshes a hit', () => {
  const cache = createBoundedModuleReuse({maxEntries: 2, maxBytes: 256, maxSingleBytes: 128});
  const compile = bytes => {
    const ticket = cache.lookup(bytes);
    if (ticket.module) return ticket.module;
    const module = cache.construct(ticket, bytes);
    cache.publish(ticket, module);
    return module;
  };
  const a = withCustomByte(10);
  const b = withCustomByte(11);
  const c = withCustomByte(12);
  const moduleA = compile(a);
  compile(b);
  assert.equal(compile(a), moduleA, 'a lookup moves A to most-recently-used');
  compile(c);

  const stats = cache.snapshot();
  assert.equal(stats.entries, 2);
  assert.equal(stats.evictions, 1);
  assert(stats.entries <= stats.maxEntries);
  assert(stats.bytes <= stats.maxBytes);
  assert.equal(cache.lookup(a).module, moduleA);
  assert.equal(cache.lookup(b).module, undefined, 'B was the least-recently-used entry');
  assert.throws(() => createBoundedModuleReuse({maxEntries: 2049}), RangeError);
});

test('shared input, intervening lookups and every tail length preserve exact miss tickets', () => {
  const cache = createBoundedModuleReuse({maxSingleBytes: 63});
  const storage = new SharedArrayBuffer(80);
  for (let n = 0; n < 4; ++n) {
    const view = new Uint8Array(storage, 3, core.length + 4 + n);
    view.set(core);
    view.set([0, 2 + n, 0, 42], core.length);
    const saved = view.slice();
    const ticket = cache.lookup(view);
    view[view.length - 1] ^= 1;
    const changed = cache.lookup(view);
    assert.deepEqual(ticket.bytes, saved);
    const original = cache.construct(ticket);
    const other = cache.construct(changed);
    assert(cache.publish(changed, other));
    assert(cache.publish(ticket, original));
    assert.equal(cache.lookup(view).module, other);
    view.set(saved);
    assert.equal(cache.lookup(view).module, original);
    for (const offset of [0, 4, view.length - 2]) {
      view[offset] ^= 1;
      assert.notEqual(cache.lookup(view).module, original);
      view[offset] ^= 1;
    }
  }
  cache.clear();
  assert.equal(cache.lookup(core).module, undefined);
});

test('successor hints compare every byte, refresh the LRU and expire on eviction', () => {
  const cache = createBoundedModuleReuse({maxEntries: 3});
  const values = [1, 2, 3, 4].map(value => {
    const bytes = new Uint8Array(core.length + 68);
    bytes.set(core);
    bytes.set([0, 66, 0, value], core.length); // Only one custom-section byte changes.
    return bytes;
  });
  const modules = values.map(v => new WebAssembly.Module(v));
  const admit = i => assert(cache.publish(cache.lookup(values[i]), modules[i]));
  admit(0);
  admit(1);
  admit(2);
  assert.equal(cache.lookup(values[2]).module, modules[2]);
  assert.equal(cache.snapshot().hintHits, 1);
  assert.equal(cache.lookup(values[1]).module, modules[1]);
  assert.equal(cache.snapshot().hintHits, 1);
  assert.equal(cache.lookup(values[0]).module, modules[0]);
  // Train and replay a cycle of modules with identical length and tail.
  for (const i of [2, 1, 0, 2, 1, 0]) assert.equal(cache.lookup(values[i]).module, modules[i]);
  assert.equal(cache.snapshot().hintHits, 6);
  admit(3);
  assert.equal(cache.lookup(values[2]).module, undefined);
  assert.equal(cache.lookup(values[1]).module, modules[1]);
  cache.clear();
  assert.equal(cache.lookup(values[1]).module, undefined);
});

test('a sole entry cannot survive a byte-budget eviction through its hint', () => {
  const a = withCustomByte(3);
  const b = core;
  const cache = createBoundedModuleReuse({maxBytes: a.length, maxSingleBytes: a.length});
  for (const bytes of [a, b, a]) {
    const ticket = cache.lookup(bytes);
    assert.equal(ticket.module, undefined);
    const module = cache.construct(ticket);
    assert(cache.publish(ticket, module));
    assert.equal(cache.lookup(bytes).module, module);
  }
  assert.equal(cache.snapshot().evictions, 2);
});

test('module reuse stays disabled unless explicitly requested', () => {
  const {host} = makeSlotHost(false);
  assert.equal(host.stats().boundedModuleReuse, undefined);
  assert.equal(host.stats().instanceReuse, undefined);
  host.assertShutdown();
});

test('idle stateless Instance reuse is bounded and cleared on shutdown', () => {
  let instanceConstructions = 0;
  const memory = new WebAssembly.Memory({initial: 1});
  const trap = () => {};
  const table = {length: 1, value: trap,
    get() { return this.value; }, set(_, value) { this.value = value; }};
  const host = createSlotHost({table, memory, slotFns: [0], allowModuleReuse: true,
    allowInstanceReuse: true, maxIdleInstances: 2,
    instantiateMemoryBlock(module) {
      ++instanceConstructions;
      return new WebAssembly.Instance(module);
    }});
  const bytes = withCustomByte(30);
  new Uint8Array(memory.buffer, 128, bytes.length).set(bytes);
  const installAndFree = () => {
    assert.equal(host.imports.kw_host_jit_compile(128, bytes.length, 0, 0), 0);
    host.imports.kw_host_jit_free(0);
  };
  installAndFree();
  installAndFree();
  assert.equal(instanceConstructions, 1, 'the second exact module reuses its idle Instance');
  assert.equal(host.stats().instanceReuse.hits, 1);
  assert.equal(host.stats().instanceReuse.entries, 1);
  host.assertShutdown();
  assert.equal(host.live.size, 0);
  assert.equal(host.stats().instanceReuse.entries, 0);
  assert.equal(host.stats().instanceReuse.clearedEntries, 1);
  assert.equal(host.stats().boundedModuleReuse.entries, 0);
});

test('mutable private globals prevent idle Instance reuse', () => {
  assert(WebAssembly.validate(stateful));
  let instanceConstructions = 0;
  const memory = new WebAssembly.Memory({initial: 1});
  const trap = () => {};
  const table = {length: 1, value: trap,
    get() { return this.value; }, set(_, value) { this.value = value; }};
  const host = createSlotHost({table, memory, slotFns: [0], allowModuleReuse: true,
    allowInstanceReuse: true,
    instantiateMemoryBlock(module) {
      ++instanceConstructions;
      return new WebAssembly.Instance(module);
    }});
  new Uint8Array(memory.buffer, 128, stateful.length).set(stateful);
  for (let i = 0; i < 2; ++i) {
    assert.equal(host.imports.kw_host_jit_compile(128, stateful.length, 0, 0), 0);
    host.imports.kw_host_jit_free(0);
  }
  assert.equal(instanceConstructions, 2);
  assert.equal(host.stats().instanceReuse.mutablePrivateGlobals, 1);
  assert.equal(host.stats().instanceReuse.entries, 0);
  host.assertShutdown();
  assert.equal(host.stats().instanceReuse.entries, 0);
});

test('shared-memory-only Wafex block passes bytecode state inspection', () => {
  assert(WebAssembly.validate(sharedMemoryBlock));
  const module = new WebAssembly.Module(sharedMemoryBlock);
  const memory = new WebAssembly.Memory({address:'i64', shared:true, initial:1n, maximum:2n});
  const state = inspectInstanceReuse(sharedMemoryBlock, module,
    typeof SharedArrayBuffer !== 'undefined' && memory.buffer instanceof SharedArrayBuffer);
  assert.equal(state.safe, true);
  assert.equal(state.importedMemories, 1);
  assert.equal(state.importedSharedMemories, 1);
  assert.equal(state.mutableGlobals, 0);
});

test('idle Instance LRU evicts strictly at its entry cap', () => {
  let instanceConstructions = 0;
  const memory = new WebAssembly.Memory({initial: 1});
  const trap = () => {};
  const table = {length: 1, value: trap,
    get() { return this.value; }, set(_, value) { this.value = value; }};
  const host = createSlotHost({table, memory, slotFns: [0], allowModuleReuse: true,
    allowInstanceReuse: true, maxIdleInstances: 2,
    instantiateMemoryBlock(module) {
      ++instanceConstructions;
      return new WebAssembly.Instance(module);
    }});
  for (const value of [40, 41, 42]) {
    const bytes = withCustomByte(value);
    new Uint8Array(memory.buffer, 128, bytes.length).set(bytes);
    assert.equal(host.imports.kw_host_jit_compile(128, bytes.length, 0, 0), 0);
    host.imports.kw_host_jit_free(0);
  }
  const stats = host.stats().instanceReuse;
  assert.equal(instanceConstructions, 3);
  assert.equal(stats.entries, 2);
  assert.equal(stats.evictions, 1);
  assert.ok(stats.peakEntries <= stats.maxEntries);
  host.assertShutdown();
  assert.equal(host.stats().instanceReuse.entries, 0);
  assert.equal(host.stats().instanceReuse.clearedEntries, 2);
});
