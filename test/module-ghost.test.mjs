// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createModuleGhost} from '../js/trackb/module-ghost.mjs';
import {createSlotHost} from '../js/trackb/slot_host.mjs';

// A valid module exporting run, plus a custom section for the size threshold.
const code = Uint8Array.from([
  0,97,115,109,1,0,0,0, 1,4,1,96,0,0, 3,2,1,0,
  7,7,1,3,114,117,110,0,0, 10,4,1,2,0,11,
]);
const wasm = new Uint8Array(code.length + 4 + 2048);
wasm.set(code);
wasm.set([0,0x81,0x10,0], code.length);
assert(WebAssembly.validate(wasm));

test('retains only repeated modules and compares unsampled bytes exactly', () => {
  const cache = createModuleGhost('ghost');
  function use(bytes, fail = false) {
    const ticket = cache.lookup(bytes);
    const module = ticket.module ?? cache.construct(ticket.bytes ?? bytes);
    if (fail) return;
    cache.instantiate(module, m => new WebAssembly.Instance(m));
    cache.publish(ticket, module);
    return module;
  }
  const first = use(wasm);
  const second = use(wasm);
  const third = use(wasm);
  assert.notEqual(first, second);
  assert.equal(second, third);
  const changed = new Uint8Array(wasm);
  changed[changed.length - 2] = 1; // Between sampled positions.
  assert(WebAssembly.validate(changed));
  assert.notEqual(use(changed), second, 'sample equality cannot authorize a hit');
  assert.equal(use(wasm), second);
  const before = cache.snapshot();
  assert.equal(before.hits, 2);
  assert(before.fullComparisons >= 3);
  assert(before.bytes <= before.maxBytes && before.entries <= before.maxEntries);
  cache.clear();
  assert.equal(cache.snapshot().entries, 0);
  assert.equal(cache.snapshot().bytes, 0);
  assert.notEqual(use(wasm), second);
});

test('slot installation creates a fresh instance with current imports each time', () => {
  const memory = new WebAssembly.Memory({initial:1});
  const input = new Uint8Array(memory.buffer, 128, wasm.length);
  input.set(wasm);
  const stub = () => {};
  const table = {length:1, value:stub, get() { return this.value; }, set(_, v) { this.value = v; }};
  const instances = [];
  const host = createSlotHost({table, memory, slotFns:[0], moduleReuse:'ghost',
    instantiateMemoryBlock(module) {
      const instance = new WebAssembly.Instance(module);
      instances.push(instance);
      return instance;
    }});
  for (let i = 0; i < 3; ++i) {
    assert.equal(host.imports.kw_host_jit_compile(128, wasm.length, 0, 0), 0);
    assert.equal(table.get(), instances[i].exports.run);
    host.imports.kw_host_jit_free(0);
    assert.equal(table.get(), stub);
  }
  assert.equal(new Set(instances).size, 3);
  assert.equal(host.stats().moduleReuse.constructs, 2);
  assert.equal(host.stats().moduleReuse.instantiations, 3);
  assert.equal(host.stats().moduleReuse.hits, 1);
  host.assertShutdown();
  assert.equal(host.stats().moduleReuse.entries, 0);
});

test('failed construction and failed instantiation are not published', () => {
  const cache = createModuleGhost('ghost');
  const invalid = new Uint8Array(wasm);
  invalid[0] ^= 1;
  assert.throws(() => cache.construct(invalid), WebAssembly.CompileError);
  const ticket = cache.lookup(wasm);
  const module = cache.construct(wasm);
  assert.throws(() => cache.instantiate(module, () => { throw Error('fail'); }));
  assert.equal(cache.snapshot().entries, 0);
  const again = cache.lookup(wasm);
  assert.equal(again.module, undefined);
  cache.publish(ticket, module); // Only the caller can publish after success.
  assert.equal(cache.snapshot().entries, 0, 'first observation is not admitted');
  assert.throws(() => createModuleGhost('invalid'), TypeError);
});
