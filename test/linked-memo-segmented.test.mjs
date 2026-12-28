// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Wasys contributors
import assert from 'node:assert/strict';
import {createLinkedMemo} from '../js/trackb/linked-memo.mjs';

const INPUT = 0x100, COUNT = 0x200, PAGE = 0x1000, OUTPUT = 0x10000;
const PAGE_BYTES = 4096, FLAG = 0x01000000, MiB = 1024 * 1024;

function fixture(options, moduleBytes = 16) {
  const memory = new WebAssembly.Memory({initial:32, maximum:32});
  let singleCalls = 0, twoCalls = 0, consumed = 0, branch = 0n;
  const original = {
    compile_snapshot(pc, ptr, len, count, out, capacity) {
      ++singleCalls;
      consumed = 0;
      branch = 0n;
      const input = new Uint8Array(memory.buffer, ptr, len);
      if (input[0] === 0xe2) { branch = 0x9000n; return 5; }
      if (input[0] === 0xe1) return -1;
      if (capacity < moduleBytes) return 0;
      new Uint8Array(memory.buffer, out, moduleBytes)[0] = input[0];
      new DataView(memory.buffer).setUint32(count, 2, true);
      consumed = len;
      return moduleBytes;
    },
    compile_snapshot_2page(pc, ptr, len, base, pagePtr, pageLen, count, out, capacity, limit, flags) {
      ++twoCalls;
      consumed = 0;
      branch = 0n;
      if (!(flags & FLAG) || pageLen !== PAGE_BYTES) return 0;
      if (capacity < moduleBytes) return 0;
      const page = new Uint8Array(memory.buffer, pagePtr, pageLen);
      new Uint8Array(memory.buffer, out, moduleBytes)[0] = page[0];
      new DataView(memory.buffer).setUint32(count, 2, true);
      consumed = len;
      return moduleBytes;
    },
    take_consumed_bytes() { const n = consumed; consumed = 0; return n; },
    get_requested_branch_page() { const n = branch; branch = 0n; return n; },
  };
  const {imports, snapshot} = createLinkedMemo(original, () => memory, options);
  function single(pc, first = 1, capacity = moduleBytes) {
    new Uint8Array(memory.buffer, INPUT, 4).set([first, 2, 3, 4]);
    return imports.compile_snapshot(pc, INPUT, 4, COUNT, OUTPUT, capacity, 8);
  }
  function two(pc, pageFirst) {
    new Uint8Array(memory.buffer, INPUT, 4).set([1, 2, 3, 4]);
    new Uint8Array(memory.buffer, PAGE, PAGE_BYTES).fill(pageFirst);
    return imports.compile_snapshot_2page(pc, INPUT, 4, 0x9000n, PAGE, PAGE_BYTES,
      COUNT, OUTPUT, moduleBytes, 8, FLAG);
  }
  return {imports, snapshot, single, two, memory,
    get singleCalls() { return singleCalls; }, get twoCalls() { return twoCalls; }};
}

assert.throws(() => createLinkedMemo({compile_snapshot() {}}, () => null, {segmented:1}), TypeError);

// A scan can evict probationary entries but cannot displace validated
// protected hits. Compare against the unchanged default LRU.
for (const segmented of [false, true]) {
  const f = fixture({segmented}, MiB);
  assert.equal('segments' in f.snapshot, segmented);
  const pc = i => 0x10000n + BigInt(i) * 16n;
  for (let i = 0; i < 7; ++i) assert.equal(f.single(pc(i)), MiB);
  for (let i = 0; i < 2; ++i) assert.equal(f.single(pc(i)), MiB);
  for (let i = 7; i < 21; ++i) assert.equal(f.single(pc(i)), MiB);
  const before = f.singleCalls;
  assert.equal(f.single(pc(0)), MiB);
  assert.equal(f.single(pc(1)), MiB);
  assert.equal(f.singleCalls - before, segmented ? 0 : 2);
  assert.ok(f.snapshot.bytes <= 8 * MiB);
  if (segmented) {
    assert.ok(f.snapshot.segments.promotions >= 2);
    assert.ok(f.snapshot.segments.probationEvictions > 0);
    // A protected entry still requires exact input and sufficient output.
    assert.equal(f.single(pc(0), 9), MiB);
    assert.equal(f.singleCalls, before + 1);
    assert.equal(new Uint8Array(f.memory.buffer, OUTPUT, 1)[0], 9);
    assert.equal(f.single(pc(0), 9, 8), 0);
    assert.equal(f.snapshot.jitMissOutputCapacity, 1);
    f.snapshot.clear();
    assert.equal(f.snapshot.segments.protectedEntries, 0);
    assert.equal(f.snapshot.segments.protectedBytes, 0);
    assert.equal(f.snapshot.bytes, 0);
  }
}

// Promotions obey the entry quota and demote at most one protected entry.
{
  const f = fixture({segmented:true});
  const pc = i => 0x100000n + BigInt(i) * 16n;
  for (let i = 0; i < 3073; ++i) assert.equal(f.single(pc(i)), 16);
  for (let i = 0; i < 3073; ++i) assert.equal(f.single(pc(i)), 16);
  assert.equal(f.snapshot.segments.protectedEntries, 3072);
  assert.equal(f.snapshot.segments.demotions, 1);
  assert.equal(f.snapshot.segments.probationEntries, 1);
  for (let i = 3073; i < 4097; ++i) assert.equal(f.single(pc(i)), 16);
  assert.equal(f.snapshot.entries, 4096);
  const before = f.singleCalls;
  assert.equal(f.single(pc(0)), 16); // oldest demoted entry was evicted
  assert.equal(f.single(pc(1)), 16); // still protected
  assert.equal(f.singleCalls, before + 1);
}

// Hints and two-page entries share the budget and can be protected, but
// still require their ordinary full-byte checks. A hint never stages a page.
{
  const f = fixture({segmented:true, twoPage:true, branchHints:true, observeEvictedKeys:true});
  const hintPc = 0x4400n, twoPc = 0x5500n;
  assert.equal(f.single(hintPc, 0xe2), 5);
  assert.equal(f.imports.get_requested_branch_page(), 0x9000n);
  assert.equal(f.single(hintPc, 0xe2), 5);
  assert.equal(f.imports.get_requested_branch_page(), 0x9000n);
  assert.equal(f.singleCalls, 1);
  assert.equal(f.two(twoPc, 7), 16);
  assert.equal(f.two(twoPc, 7), 16);
  assert.equal(f.twoCalls, 1);
  assert.equal(f.two(twoPc, 8), 16);
  assert.equal(f.twoCalls, 2, 'protected two-page entry rechecks page bytes');
  assert.equal(new Uint8Array(f.memory.buffer, OUTPUT, 1)[0], 8);
  assert.equal(f.snapshot.jitMissTwoPageContentChanged, 1);
  assert.equal(f.single(hintPc, 0xe2), 5);
  assert.equal(f.singleCalls, 1);
  assert.equal(f.single(hintPc, 0xe1), -1);
  assert.equal(f.singleCalls, 2, 'changed hint input is not reused');
  assert.equal(f.imports.get_requested_branch_page(), 0n);
}

{
  const f = fixture({expanded:true, segmented:true});
  assert.ok(f.snapshot.maxPayloadBytes <= 32 * MiB);
  assert.ok(f.snapshot.segments.protectedByteLimit <= 24 * MiB);
}

console.log('segmented linked memo: PASS');
