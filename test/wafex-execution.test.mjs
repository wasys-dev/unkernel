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


test('linked segmentation is opt-in and reports validated hits', () => {
  const old = process.env.WAFEX_CI_LINKED_SEGMENTED;
  try {
    const memory = new WebAssembly.Memory({initial:1});
    let compiled = 0, consumed = 0;
    const make = () => createExecution('memo', {}, () => ({
      compile_snapshot(pc, ptr, len, count, out) {
        ++compiled;
        new Uint8Array(memory.buffer, out, 16)[0] = 0x7f;
        new DataView(memory.buffer).setUint32(count, 2, true);
        consumed = len;
        return 16;
      },
      compile_snapshot_2page() { throw Error('unexpected two-page compile'); },
      take_consumed_bytes() { const n = consumed; consumed = 0; return n; },
    }), () => memory, () => ({}));
    for (const enabled of [false, true]) {
      if (enabled) process.env.WAFEX_CI_LINKED_SEGMENTED = '1';
      else delete process.env.WAFEX_CI_LINKED_SEGMENTED;
      const instance = make();
      new Uint8Array(memory.buffer, 0x100, 4).set([1, 2, 3, 4]);
      const before = compiled;
      for (let i = 0; i < 2; ++i)
        assert.equal(instance.imports.compile_snapshot(0x4000n, 0x100, 4, 0x200, 0x300, 64, 8), 16);
      assert.equal(compiled, before + 1);
      const linked = instance.snapshot().linked;
      assert.equal(linked.hits, 1);
      assert.equal('segments' in linked, enabled);
      if (enabled) assert.equal(linked.segments.promotions, 1);
      instance.release();
    }
  } finally {
    if (old === undefined) delete process.env.WAFEX_CI_LINKED_SEGMENTED;
    else process.env.WAFEX_CI_LINKED_SEGMENTED = old;
  }
});
