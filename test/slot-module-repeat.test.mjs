// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Wasys contributors
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSlotHost} from '../js/trackb/slot_host.mjs';
import {createModuleReuse, observeModuleCompiler} from '../js/trackb/module-reuse.mjs';

function wasm(value) {
  return Uint8Array.of(0,97,115,109,1,0,0,0,
    1,5,1,96,0,1,127, 3,2,1,0, 7,7,1,3,114,117,110,0,0,
    10,6,1,4,0,65,value,11);
}
function padded(value, pad = 256) {
  const base = wasm(value);
  // A custom section makes the final instruction byte fall between the
  // sampled hash positions. Both modules still have valid, distinct code.
  const size = pad + 1;
  const prefix = [0, size & 127 | 128, size >>> 7, 0];
  const out = new Uint8Array(8 + prefix.length + pad + base.length - 8);
  out.set(base.subarray(0,8));
  out.set(prefix,8);
  out.set(base.subarray(8),8 + prefix.length + pad);
  return out;
}
function fixture(moduleReuse, shared = false) {
  const table = new WebAssembly.Table({initial:1,element:'anyfunc'});
  const trap = new WebAssembly.Instance(new WebAssembly.Module(wasm(127))).exports.run;
  table.set(0, trap);
  const memory = new WebAssembly.Memory(shared
    ? {initial:1, maximum:1, shared:true} : {initial:1});
  const attempts = [];
  let fail = false;
  const host = createSlotHost({
    table, memory, slotFns:[0], moduleReuse,
    instantiateMemoryBlock(module) {
      const attempt = {module};
      attempts.push(attempt);
      if (fail) { fail = false; throw Error('injected failure'); }
      attempt.instance = new WebAssembly.Instance(module);
      return attempt.instance;
    },
  });
  return {
    host, table, memory, trap, attempts,
    failNext() { fail = true; },
    install(bytes) {
      new Uint8Array(memory.buffer, 256, bytes.length).set(bytes);
      return host.imports.kw_host_jit_compile(256, bytes.length, 0, 0);
    },
    free() { host.imports.kw_host_jit_free(0); },
  };
}

test('repeat admits after two successful installs, instantiates and releases every time', () => {
  for (const shared of [false, true]) {
    const f = fixture('repeat', shared);
    const a = wasm(1), b = wasm(2);
    assert.equal(f.install(a), 0);
    const first = f.attempts.at(-1);
    assert.equal(f.table.get(0)(), 1);
    f.free();
    assert.equal(f.table.get(0), f.trap);
    assert.equal(f.install(a), 0);
    const second = f.attempts.at(-1);
    assert.notEqual(second.module, first.module);
    f.free();
    assert.equal(f.install(a), 0);
    const third = f.attempts.at(-1);
    assert.equal(third.module, second.module);
    assert.notEqual(third.instance, second.instance);
    f.free();
    assert.equal(f.install(b), 0);
    assert.equal(f.table.get(0)(), 2);
    f.free();
    assert.equal(f.install(a), 0);
    assert.equal(f.table.get(0)(), 1);
    f.free();
    const s = f.host.stats().moduleReuse;
    assert.equal(s.constructs, 3);
    assert.equal(s.hits, 2);
    assert.equal(s.exactRepeats, 3);
    assert.equal(s.promotions, 1);
    assert.equal(s.entries, 2);
    s.entries = 999;
    assert.equal(f.host.stats().moduleReuse.entries, 2);
    f.host.assertShutdown();
    assert.equal(f.host.stats().moduleReuse.entries, 0);
    assert.equal(f.host.stats().moduleReuse.retainedModules, 0);
  }
});

test('sample collisions, rewritten bytes and invalid or failed installs never reuse wrong code', () => {
  const f = fixture('repeat');
  const a = padded(1), b = padded(2);
  assert.equal(f.install(a), 0);
  f.free();
  f.failNext();
  assert.equal(f.install(a), -1);
  assert.equal(f.table.get(0), f.trap);
  assert.equal(f.host.stats().moduleReuse.retainedModules, 0);
  assert.equal(f.install(a), 0);
  f.free();
  assert.equal(f.install(b), 0);
  assert.equal(f.table.get(0)(), 2);
  f.free();
  assert.equal(f.install(a), 0);
  assert.equal(f.table.get(0)(), 1);
  f.free();
  assert.equal(f.install(Uint8Array.of(0,1,2,3)), -1);
  const s = f.host.stats().moduleReuse;
  assert(s.hashCollisions > 0);
  assert.equal(s.constructFailures, 1);
  assert.equal(s.entries, 2);
  f.host.assertShutdown();
});

test('observe is non-reusing and the default is off', () => {
  const a = fixture(undefined), b = fixture('observe');
  for (const f of [a,b]) {
    for (let i = 0; i < 3; ++i) { assert.equal(f.install(wasm(3)), 0); f.free(); }
    assert.notEqual(f.attempts[0].module, f.attempts[2].module);
  }
  assert.equal(a.host.stats().moduleReuse, undefined);
  const s = b.host.stats().moduleReuse;
  assert.equal(s.constructs, 3);
  assert.equal(s.exactRepeats, 2);
  assert.equal(s.hits, 0);
  assert.equal(s.retainedModules, 0);
  a.host.assertShutdown();
  b.host.assertShutdown();
});

test('witness and module retention have separate hard limits', () => {
  const cache = createModuleReuse('repeat');
  // Cache bookkeeping only; the module object is never executed.
  for (let i = 0; i < 9000; ++i) {
    const bytes = new Uint8Array(1024);
    // The bounded hash samples offsets 0 and 16 for a 1024-byte input.
    // Vary both so distinct entries reach the eviction limits.
    bytes[0] = i & 255;
    bytes[16] = (i >>> 8) & 255;
    const first = cache.lookup(bytes);
    cache.publish(first, {});
    const second = cache.lookup(bytes);
    cache.publish(second, {});
  }
  const s = cache.snapshot();
  assert(s.entries <= 8192 && s.bytes <= 8 * 1024 * 1024);
  assert(s.retainedModules <= 512 && s.retainedBytes <= 4 * 1024 * 1024);
  assert(s.witnessEvictions > 0 && s.moduleEvictions > 0);
  cache.clear();
  assert.equal(cache.snapshot().bytes, 0);
});

test('compiler output counts are separate from Module construction', () => {
  let n = 0;
  const compiler = {compile() { return ++n === 1 ? {block:wasm(1)} : {coldIR:Uint8Array.of(1,2)}; }};
  const observed = observeModuleCompiler(compiler);
  observed.compiler.compile();
  observed.compiler.compile();
  const s = observed.snapshot();
  assert.equal(s.calls, 2);
  assert.equal(s.wasmEmits, 1);
  assert.equal(s.wasmBytes, wasm(1).length);
  assert.equal(s.coldBytes, 2);
});

test('tiered admission requires two costly builds and exact bytes', () => {
  const cache = createModuleReuse('tiered');
  assert.equal(cache.lookup(wasm(1)), null);
  const a = padded(1, 4096), b = padded(2, 4096);
  let t = cache.lookup(a);
  t.constructMs = 0.01;
  cache.publish(t, {});
  assert.equal(cache.snapshot().entries, 0);
  t = cache.lookup(a);
  t.constructMs = 0.2;
  cache.publish(t, {});
  assert.equal(cache.snapshot().entries, 1);
  t = cache.lookup(a);
  t.constructMs = 0.01;
  cache.publish(t, {});
  assert.equal(cache.snapshot().entries, 0);
  t = cache.lookup(a);
  t.constructMs = 0.2;
  cache.publish(t, {});
  t = cache.lookup(a);
  t.constructMs = 0.2;
  const module = {};
  cache.publish(t, module);
  assert.equal(cache.lookup(a).module, module);
  const other = cache.lookup(b);
  assert.equal(other.module, undefined);
  assert.equal(cache.snapshot().smallBypasses, 1);
  assert.equal(cache.snapshot().cheapBypasses, 2);
  cache.clear();
});

test('tiered host keeps instantiation and rewritten small code independent', () => {
  const f = fixture('tiered');
  for (const value of [1, 1, 2, 1]) {
    assert.equal(f.install(wasm(value)), 0);
    assert.equal(f.table.get(0)(), value);
    f.free();
  }
  const s = f.host.stats().moduleReuse;
  assert.equal(s.smallBypasses, 4);
  assert.equal(s.constructs, 4);
  assert.equal(s.instantiations, 4);
  assert.equal(s.hits, 0);
  assert.equal(s.entries, 0);
  f.host.assertShutdown();
});
