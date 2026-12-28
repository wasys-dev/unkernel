// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {checkRuntime, createExecution} from '../js/trackb/execution.mjs';

test('a JIT-only kernel cannot silently enter hybrid mode', () => {
  const empty = new WebAssembly.Module(Uint8Array.of(0,97,115,109,1,0,0,0));
  assert.throws(() => checkRuntime(empty, empty, 'hybrid'), /Missing cold IR export/);
  assert.throws(() => checkRuntime(empty, empty, 'other'), /Unknown/);
  checkRuntime(empty, empty, 'jit');
});
test('hybrid selects authorization before promotion and falls back on a forced single instruction', () => {
  const events = [];
  const memory = new WebAssembly.Memory({initial: 1});
  const exports = {
    kwfex_abi10_cir_rebind_set_enabled(enable) { events.push(['authorize',enable]); return 1; },
    kwfex_abi10_cir_set_enabled(enable, threshold) { events.push(['enable',enable,threshold]); return 1; },
  };
  const compiler = {compile() { throw Error('must use linked fallback'); }};
  const make = () => createExecution('hybrid', compiler, () => ({
    compile_snapshot() { events.push('fallback'); return -1; },
    compile_snapshot_2page() { throw Error('wrong path'); },
    get_requested_branch_page() { return 0n; },
    take_consumed_bytes() { return 0; },
  }), () => memory, () => exports);
  for (const instance of [make(), make()]) {
    assert.equal(instance.imports.mode0_enabled(), 1);
    for (let i=0;i<2;i++) assert.equal(instance.imports.compile_snapshot(400n,0,1,40,64,2048,1), -1);
    assert.deepEqual(events.splice(0), [['authorize',1],['enable',1,128],'fallback','fallback']);
  }
});

test('memo reuse repeats only the request, not a stale second-page authorization', () => {
  const memory = new WebAssembly.Memory({initial:1});
  let requests = 0;
  function run(policy) {
    return createExecution('memo', {}, () => ({
      compile_snapshot() { ++requests; return 5; },
      get_requested_branch_page() { return 0x4000n; },
      compile_snapshot_2page() { throw Error('requires a fresh authorized second page'); },
      take_consumed_bytes() { return 0; },
    }), () => memory, () => ({}), policy);
  }
  for (const policy of [undefined, 'large', 'reuse']) {
    requests = 0;
    const instance = run(policy);
    for (let i = 0; i < 3; ++i) {
      if (i === 2) new Uint8Array(memory.buffer)[0] ^= 1;
      assert.equal(instance.imports.compile_snapshot(400n,0,4,40,64,2048,8), 5);
      assert.equal(instance.imports.get_requested_branch_page(), 0x4000n);
    }
    assert.equal(requests, policy === 'reuse' ? 2 : 3);
    instance.release();
  }
  assert.throws(() => run('unknown'), TypeError);
});
