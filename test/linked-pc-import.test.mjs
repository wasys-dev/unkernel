// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSnapshotImports} from '../js/trackb/snapshot-compiler.mjs';
import {createLinkedPCReplay} from '../js/trackb/linked-pc-replay.mjs';
import {createLinkedMemo} from '../js/trackb/linked-memo.mjs';

function fixture() {
  const memory = new WebAssembly.Memory({initial:1, maximum:2});
  const ram = new Uint8Array(memory.buffer);
  const bytes = Uint8Array.of(0x89,0xd8,0x83,0xc0,1,0x75,0xf9,0x90);
  ram.set(bytes, 32);
  const replay = createLinkedPCReplay();
  const calls = [];
  let consumed = 0, staged = false, requestPage = false;
  const compiler = {
    linkedPCReplay:replay,
    getLastDecodedBytes:() => consumed,
    stageBranchPage() { staged = true; },
    clearBranchPage() { staged = false; },
    compile(pc, input, limit, pages, options) {
      calls.push({pc, limit, pages, options, staged});
      if (requestPage && options.branchPage && !staged) return {needBranchPage:0x9000n};
      consumed = limit === 1 ? 2 : 7;
      const block = Uint8Array.of(0,97,115,109,1,0,0,0,0,2,0,42);
      return {block, telemetry:{decoded:limit === 1 ? 1 : 3},
        ...(options.linkedPC ? {exitOffset:2n} : {})};
    },
  };
  const imports = createSnapshotImports(compiler, () => memory);
  const run = (pc, limit=8, capacity=64) =>
    imports.compile_snapshot(pc, 32n, bytes.length, 96n, 128n, capacity, limit);
  return {memory, ram, bytes, replay, calls, imports, run, setRequest(v) { requestPage=v; }};
}

test('actual compile, cross PC replay, correct consumed bytes and separate accounting', () => {
  const f = fixture();
  const memo = createLinkedMemo(f.imports, () => f.memory, {twoPage:true,shortBlocks:true});
  const run = pc => memo.imports.compile_snapshot(pc, 32n, 8, 96n, 128n, 64, 8);
  assert.equal(run(0x1100n), 12);
  const out = f.ram.slice(128,140);
  assert.equal(run(0x2100n), 12);
  assert.deepEqual(f.ram.slice(128,140), out);
  assert.equal(new DataView(f.memory.buffer).getUint32(96,true), 3);
  assert.equal(f.calls.length, 1);
  assert.equal(f.replay.snapshot().hits, 1);
  assert.equal(memo.snapshot.moduleOutputs, 1);
  assert.equal(memo.snapshot.replayedOutputs, 1);
  assert.equal(run(0x1100n), 12); // ordinary exact-PC cache
  assert.equal(f.calls.length, 1);
  assert.equal(memo.snapshot.hits, 1);
});

test('changed bytes, budget, capacity and memory size fall back to actual compile', () => {
  const f = fixture();
  assert.equal(f.run(0x1100n), 12);
  f.ram[39] ^= 1;
  assert.equal(f.run(0x2100n), 12);
  f.ram[39] ^= 1;
  assert.equal(f.run(0x3100n, 9), 12);
  assert.equal(f.run(0x4100n, 8, 11), 0);
  assert.equal(f.imports.snapshot_was_replayed(), false);
  assert.equal(f.imports.take_consumed_bytes(), 0);
  assert.equal(f.calls.length, 4);
  f.memory.grow(1);
  f.ram = new Uint8Array(f.memory.buffer);
  f.ram.set(f.bytes,32);
  assert.equal(f.run(0x5100n), 12);
  assert.equal(f.calls.length, 5);
  assert.equal(f.calls.at(-1).pages, 2);
});

test('single step, staged branch and branch request never replay', () => {
  const f = fixture();
  assert.equal(f.run(0x1100n), 12);
  assert.equal(f.run(0x2100n, 1), 12);
  assert.equal(f.calls.at(-1).options.linkedPC, false);
  f.setRequest(true);
  assert.equal(f.run(0x3101n), 5);
  assert.equal(f.imports.get_requested_branch_page(), 0x9000n);
  assert.equal(f.imports.compile_snapshot_2page(0x3101n,32n,8,0x9000n,4096n,4096,96n,128n,64,8,0x01000000),12);
  assert.equal(f.calls.at(-1).staged, true);
  assert.equal(f.calls.at(-1).options.linkedPC, false);
  assert.equal(f.imports.snapshot_was_replayed(), false);
  assert.equal(f.imports.take_consumed_bytes(), 7);
  assert.equal(f.replay.snapshot().hits, 0);
});

test('out of bounds publication fails before writing and clears replay status', () => {
  const f = fixture();
  assert.equal(f.run(0x1100n), 12);
  const before = f.ram.slice(128,140);
  assert.throws(() => f.imports.compile_snapshot(0x2100n,32n,8,65535n,128n,64,8), RangeError);
  assert.deepEqual(f.ram.slice(128,140), before);
  assert.equal(f.imports.snapshot_was_replayed(), false);
  assert.equal(f.imports.take_consumed_bytes(), 0);
});
