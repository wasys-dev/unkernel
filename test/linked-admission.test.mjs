// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createLinkedMemo} from '../js/trackb/linked-memo.mjs';
import {createExecution} from '../js/trackb/execution.mjs';

function setup(admission) {
  const memory = new WebAssembly.Memory({initial: 1});
  const bytes = new Uint8Array(memory.buffer);
  let calls = 0;
  let requestedPage = 0n;
  let consumed = 0;
  const source = {
    compile_snapshot(pc, ptr, length, count, output, capacity) {
      ++calls;
      requestedPage = 0n;
      consumed = 0;
      if (bytes[ptr] === 2) { requestedPage = 0x9000n; return 5; }
      if (capacity < 8) return 0;
      bytes.set([0,97,115,109,1,0,0,0], output);
      new DataView(memory.buffer).setUint32(count, 2, true);
      consumed = length;
      return 8;
    },
    compile_snapshot_2page() { throw Error('unexpected two-page compile'); },
    get_requested_branch_page() { const p = requestedPage; requestedPage = 0n; return p; },
    take_consumed_bytes() { const n = consumed; consumed = 0; return n; },
  };
  const memo = createLinkedMemo(source, () => memory, {
    twoPage:true, branchHints:true, shortBlocks:true, expanded:true, admission,
  });
  return {memory, bytes, memo, get calls() { return calls; }};
}

for (const admission of ['all','pc75','pc50']) {
  test(admission + ': full checks remain in force after deterministic admission', () => {
    const state = setup(admission);
    const {bytes, memo} = state;
    const call = pc => memo.imports.compile_snapshot(pc, 32, 4, 64, 128, 64, 8);
    bytes.set([1,2,3,4],32);
    let admitted = 0;
    for (let i = 0; i < 256; ++i) {
      const pc = 0x1000n + BigInt(4 * i);
      const before = state.calls;
      assert.equal(call(pc), 8);
      assert.equal(call(pc), 8);
      if (state.calls === before + 1) ++admitted;
      else assert.equal(state.calls, before + 2);
      assert.equal(memo.imports.take_consumed_bytes(), 4);
      // Changed bytes cannot be replayed even for an admitted PC.
      bytes[35] = 5;
      const prior = state.calls;
      assert.equal(call(pc), 8);
      assert.equal(state.calls, prior + 1);
      bytes[35] = 4;
    }
    if (admission === 'all') assert.equal(admitted, 256);
    else assert(admitted > 0 && admitted < 256);
    assert.equal(memo.snapshot.admission, admission);
    assert.equal(memo.snapshot.admissionRejects > 0, admission !== 'all');
    assert(memo.snapshot.bytes <= 32 * 1024 * 1024);
    // Hints are requests, not authorization: page must be requested afresh.
    bytes[32] = 2;
    for (let i = 0; i < 2; ++i) {
      assert.equal(call(0x1000n), 5);
      assert.equal(memo.imports.get_requested_branch_page(), 0x9000n);
    }
    memo.snapshot.clear();
    assert.equal(memo.snapshot.entries, 0);
    assert.equal(memo.snapshot.bytes, 0);
  });
}

test('policy is explicit and restricted to memo mode', () => {
  const createImports = () => ({compile_snapshot() {}, compile_snapshot_2page() {},
    get_requested_branch_page() { return 0n; }});
  const memory = () => new WebAssembly.Memory({initial:1});
  assert.throws(() => createLinkedMemo(createImports(), memory, {admission:'bad'}), TypeError);
  assert.throws(() => createExecution('jit', {}, createImports, memory, () => ({}), 'reuse-pc75'), TypeError);
  for (const [policy, expected] of [['reuse','all'],['reuse-pc75','pc75'],['reuse-pc50','pc50']]) {
    const exec = createExecution('memo', {}, createImports, memory, () => ({}), policy);
    const snapshot = exec.snapshot().linked;
    assert.equal(snapshot.admission, expected);
    assert(snapshot.expandedEnabled && snapshot.shortBlocks && snapshot.branchHintsEnabled);
    assert.equal(snapshot.maxPayloadBytes, 32 * 1024 * 1024);
    exec.release();
  }
});
