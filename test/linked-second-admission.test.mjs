// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createLinkedMemo} from '../js/trackb/linked-memo.mjs';
import {createExecution} from '../js/trackb/execution.mjs';

function setup(admission) {
  const memory = new WebAssembly.Memory({initial:2});
  const bytes = new Uint8Array(memory.buffer);
  bytes[32] = 1;
  let calls = 0, consumed = 0, page = 0n;
  function emit(count, output, capacity, length) {
    ++calls;
    if (bytes[32] === 2) { page = 0x9000n; return 5; }
    if (capacity < 8) return 0;
    bytes.set([0,97,115,109,1,0,0,0], output);
    new DataView(memory.buffer).setUint32(count, 2, true);
    consumed = length;
    return 8;
  }
  const source = {
    compile_snapshot(pc, ptr, length, count, output, capacity) {
      return emit(count, output, capacity, length);
    },
    compile_snapshot_2page(pc, ptr, length, base, pagePtr, pageLen, count, output, capacity) {
      return emit(count, output, capacity, length);
    },
    take_consumed_bytes() { const c = consumed; consumed = 0; return c; },
    get_requested_branch_page() { const p = page; page = 0n; return p; },
  };
  const memo = createLinkedMemo(source, () => memory, {
    twoPage:true, branchHints:true, expanded:true, shortBlocks:true, admission,
  });
  return {memo, bytes, get calls() { return calls; }};
}

test('second observation admits only newly compiled and fully verified outputs', () => {
  const s = setup('second');
  const call = (pc=0x4000n, limit=8) => s.memo.imports.compile_snapshot(pc,32,4,64,128,64,limit);
  assert.equal(call(), 8);
  assert.equal(s.memo.snapshot.entries, 0);
  assert.equal(call(), 8);
  assert.equal(s.memo.snapshot.entries, 1);
  assert.equal(call(), 8);
  assert.equal(s.calls, 2);
  assert.equal(s.memo.imports.take_consumed_bytes(), 4);
  s.bytes[35] = 9;
  assert.equal(call(), 8);
  assert.equal(s.calls, 3, 'changed input must compile');
  assert.equal(call(0x4000n, 9), 8);
  assert.equal(s.calls, 4, 'changed limit must compile');
  assert(s.memo.snapshot.admissionRejects >= 2);
  assert(s.memo.snapshot.admissionRepeats >= 2);
  assert.equal(s.memo.snapshot.admissionMetadataBytes, 32768 * 28);
  assert(s.memo.snapshot.bytes <= 32 * 1024 * 1024);
  s.memo.snapshot.clear();
  assert.equal(s.memo.snapshot.entries, 0);
  assert.equal(s.memo.snapshot.bytes, 0);
  assert.equal(call(), 8);
  assert.equal(s.memo.snapshot.entries, 0, 'clear forgets admission history');
});

test('two-page data is checked on hits and branch requests remain immediately reusable', () => {
  const s = setup('second');
  const call = () => s.memo.imports.compile_snapshot_2page(
    0x5000n,32,4,0x9000n,4096,4096,64,128,64,8,0x01000000);
  assert.equal(call(), 8); assert.equal(call(), 8); assert.equal(call(), 8);
  assert.equal(s.calls, 2);
  s.bytes[4097] = 1;
  assert.equal(call(), 8); assert.equal(s.calls, 3);
  s.bytes[32] = 2;
  const single = () => s.memo.imports.compile_snapshot(0x6000n,32,4,64,128,64,8);
  assert.equal(single(), 5); assert.equal(s.memo.imports.get_requested_branch_page(), 0x9000n);
  const before = s.calls;
  assert.equal(single(), 5); assert.equal(s.memo.imports.get_requested_branch_page(), 0x9000n);
  assert.equal(s.calls, before);
});

test('second admission is explicit and retains original default', () => {
  const make = () => ({compile_snapshot() {}, compile_snapshot_2page() {},
    get_requested_branch_page() { return 0n; }});
  const memory = () => new WebAssembly.Memory({initial:1});
  assert.throws(() => createLinkedMemo(make(), memory, {admission:'other'}), TypeError);
  assert.throws(() => createExecution('jit', {}, make, memory, () => ({}), 'reuse-second'), TypeError);
  const exec = createExecution('memo', {}, make, memory, () => ({}), 'reuse-second');
  assert.equal(exec.snapshot().linked.admission, 'second');
  assert(exec.snapshot().linked.shortBlocks && exec.snapshot().linked.branchHintsEnabled);
  exec.release();
});
