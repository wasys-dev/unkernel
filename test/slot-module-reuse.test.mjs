// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createWafexHostRuntime} from '../js/trackb/slot_host.mjs';

function wasmReturning(value) {
  return Uint8Array.of(
    0x00,0x61,0x73,0x6d,0x01,0x00,0x00,0x00,
    0x01,0x05,0x01,0x60,0x00,0x01,0x7f,
    0x03,0x02,0x01,0x00,
    0x07,0x07,0x01,0x03,0x72,0x75,0x6e,0x00,0x00,
    0x0a,0x06,0x01,0x04,0x00,0x41,value,0x0b,
  );
}

const INVALID_WASM = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 0xff);
const PTR = 128;

async function makeHost({reuseModules = false, failInstantiate = () => false} = {}) {
  const table = new WebAssembly.Table({initial:1, element:'anyfunc'});
  const trapModule = new WebAssembly.Module(wasmReturning(0x7f)); // i32.const -1
  const trap = new WebAssembly.Instance(trapModule).exports.run;
  table.set(0, trap);
  const memory = new WebAssembly.Memory({initial:1});
  const attempts = [];
  const snapshotBlock = {
    instantiateMemoryBlock(compiled) {
      const attempt = {compiled, instance:null};
      attempts.push(attempt);
      if (failInstantiate()) throw Error('synthetic instance failure');
      attempt.instance = new WebAssembly.Instance(compiled);
      return attempt.instance;
    },
  };
  const kernel = {
    __indirect_function_table:table,
    memory,
    kwfex_slot_capacity:() => 1,
    kwfex_slot_table_fn:() => 0,
  };
  const hostRuntime = await createWafexHostRuntime(kernel, {
    snapshotBlock,
    slotFns:[0],
    runtime:{},
    memory,
    fastInstantiate:false,
    reuseModules,
  });
  const host = hostRuntime.getHost();
  return {
    hostRuntime,
    host,
    memory,
    table,
    trap,
    attempts,
    write(bytes) { new Uint8Array(memory.buffer, PTR, bytes.byteLength).set(bytes); },
    compile(bytes) {
      this.write(bytes);
      return hostRuntime.imports.kw_host_jit_compile(PTR, bytes.byteLength, 0, 0);
    },
    release() { hostRuntime.imports.kw_host_jit_free(0); },
  };
}

test('reuseModules caches only exact modules and reinstalls as fresh instances', async () => {
  const h = await makeHost({reuseModules:true});
  assert.deepEqual(h.hostRuntime.stats().moduleReuse,
    {hits:0, misses:0, evictions:0, bytes:0, entries:0});

  const moduleA = wasmReturning(0);
  const moduleB = wasmReturning(1); // same length, a changed instruction byte
  assert.equal(h.compile(moduleA), 0);
  const first = h.attempts.at(-1);
  const firstRun = h.table.get(0);
  assert.equal(firstRun(), 0);
  h.release();
  assert.equal(h.table.get(0), h.trap);

  assert.equal(h.compile(moduleA), 0);
  const second = h.attempts.at(-1);
  const secondRun = h.table.get(0);
  assert.equal(second.compiled, first.compiled, 'exact bytes reuse the compiled module');
  assert.notEqual(second.instance, first.instance, 'each install creates a new instance');
  assert.notEqual(secondRun, firstRun, 'each instance publishes its own run function');
  assert.equal(secondRun(), 0);
  h.release();

  assert.equal(h.compile(moduleB), 0);
  const changed = h.attempts.at(-1);
  assert.notEqual(changed.compiled, first.compiled, 'changed bytes miss the cache');
  assert.equal(h.table.get(0)(), 1);
  h.release();

  // Rewriting guest memory did not mutate the cache-owned bytes for module A.
  assert.equal(h.compile(moduleA), 0);
  const restored = h.attempts.at(-1);
  assert.equal(restored.compiled, first.compiled);
  assert.equal(h.table.get(0)(), 0);
  h.release();

  const beforeClose = h.hostRuntime.stats();
  assert.deepEqual(beforeClose.moduleReuse,
    {hits:2, misses:2, evictions:0,
      bytes:moduleA.byteLength + moduleB.byteLength, entries:2});
  beforeClose.moduleReuse.hits = 99;
  assert.equal(h.hostRuntime.stats().moduleReuse.hits, 2,
    'stats returns an independent nested snapshot');
  h.hostRuntime.close();
  assert.deepEqual(h.hostRuntime.stats().moduleReuse,
    {hits:2, misses:2, evictions:0, bytes:0, entries:0},
    'close drops Module and byte references');
});

test('failed compilation and failed instantiation do not publish a cache entry', async () => {
  let failNextInstance = false;
  const h = await makeHost({reuseModules:true, failInstantiate:() => {
    if (!failNextInstance) return false;
    failNextInstance = false;
    return true;
  }});
  const baseline = wasmReturning(0);
  assert.equal(h.compile(baseline), 0);
  h.release();
  const entriesBefore = h.hostRuntime.stats().moduleReuse.entries;

  const candidate = wasmReturning(7);
  failNextInstance = true;
  assert.equal(h.compile(candidate), -1);
  assert.equal(h.table.get(0), h.trap, 'failed install leaves the slot trapping');
  const failedModule = h.attempts.at(-1).compiled;
  assert.equal(h.hostRuntime.stats().moduleReuse.entries, entriesBefore,
    'failed instance is not cached');

  assert.equal(h.compile(candidate), 0);
  const retryModule = h.attempts.at(-1).compiled;
  assert.notEqual(retryModule, failedModule, 'retry recompiles after failed instance');
  assert.equal(h.table.get(0)(), 7);
  h.release();
  const entriesAfterRetry = h.hostRuntime.stats().moduleReuse.entries;

  assert.equal(h.compile(INVALID_WASM), -1);
  assert.equal(h.table.get(0), h.trap, 'invalid module leaves the slot trapping');
  assert.equal(h.hostRuntime.stats().moduleReuse.entries, entriesAfterRetry,
    'invalid module bytes are not cached');
  assert.deepEqual(h.hostRuntime.stats().moduleReuse,
    {hits:0, misses:4, evictions:0,
      bytes:baseline.byteLength + candidate.byteLength, entries:2});
  h.hostRuntime.close();
});

test('module reuse is opt-in and isolated per host runtime', async () => {
  const bytes = wasmReturning(3);
  const disabled = await makeHost();
  assert.equal('moduleReuse' in disabled.hostRuntime.stats(), false);
  assert.equal(disabled.compile(bytes), 0);
  const disabledFirst = disabled.attempts.at(-1).compiled;
  disabled.release();
  assert.equal(disabled.compile(bytes), 0);
  assert.notEqual(disabled.attempts.at(-1).compiled, disabledFirst,
    'default-off hosts compile every install');
  disabled.release();

  const vmA = await makeHost({reuseModules:true});
  const vmB = await makeHost({reuseModules:true});
  assert.equal(vmA.compile(bytes), 0);
  const moduleA = vmA.attempts.at(-1).compiled;
  assert.equal(vmB.compile(bytes), 0);
  const moduleB = vmB.attempts.at(-1).compiled;
  assert.notEqual(moduleA, moduleB, 'separate VM hosts do not share cached modules');
  vmA.release();
  vmB.release();
  assert.equal(vmA.hostRuntime.stats().moduleReuse.misses, 1);
  assert.equal(vmB.hostRuntime.stats().moduleReuse.misses, 1);
  disabled.hostRuntime.assertShutdown();
  vmA.hostRuntime.assertShutdown();
  vmB.hostRuntime.assertShutdown();
});
