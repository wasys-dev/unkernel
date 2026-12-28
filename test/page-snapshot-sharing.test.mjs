// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {createLinkedMemo} from '../js/trackb/linked-memo.mjs';

const PAGE = 4096;
const FLAG = 0x01000000;
const INPUT = 0x100;
const COUNT = 0x300;
const OUTPUT = 0x400;
const PAGE_PTR = 0x1000;
const MODULE = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 1, 2, 3, 4]);

function makeHarness(options = {twoPage:true, shareTwoPageSnapshots:true}) {
  const memory = new WebAssembly.Memory({initial:2, maximum:4});
  let calls = 0;
  let consumed = 0;
  const imports = {
    compile_snapshot() { throw new Error('unexpected single-page fallback'); },
    compile_snapshot_2page(pc, inputPtr, inputLength, pageBase, pagePtr, pageLength,
      countPtr, outputPtr, capacity, limit, flags) {
      ++calls;
      consumed = inputLength;
      assert.equal(pageLength, PAGE);
      assert.ok(flags & FLAG);
      if (capacity < MODULE.byteLength) return 0;
      new Uint8Array(memory.buffer, outputPtr, MODULE.byteLength).set(MODULE);
      new DataView(memory.buffer).setUint32(countPtr, 2, true);
      return MODULE.byteLength;
    },
    take_consumed_bytes() {
      const value = consumed;
      consumed = 0;
      return value;
    },
    get_requested_branch_page() { return 0n; },
  };
  const wrapped = createLinkedMemo(imports, () => memory, options);
  function compile({pc, pageBase = 0x9000n, input = Uint8Array.from([1, 2, 3, 4]),
    page = new Uint8Array(PAGE), flags = FLAG, limit = 8, capacity = 64}) {
    new Uint8Array(memory.buffer, INPUT, input.byteLength).set(input);
    new Uint8Array(memory.buffer, PAGE_PTR, PAGE).set(page);
    return wrapped.imports.compile_snapshot_2page(pc, INPUT, input.byteLength, pageBase,
      PAGE_PTR, PAGE, COUNT, OUTPUT, capacity, limit, flags);
  }
  return {memory, calls:() => calls, compile, snapshot:wrapped.snapshot};
}

const defaultHarness = makeHarness({twoPage:true});
assert.equal(defaultHarness.snapshot.sharedTwoPageSnapshotsEnabled, false);

const harness = makeHarness();
assert.equal(harness.snapshot.sharedTwoPageSnapshotsEnabled, true);
const pageA = new Uint8Array(PAGE).fill(0x31);
const inputA = Uint8Array.from([1, 2, 3, 4]);
const inputB = Uint8Array.from([5, 6, 7, 8]);
const pcA = 0x5000n;
const pcB = 0x6000n;
assert.equal(harness.compile({pc:pcA, input:inputA, page:pageA}), MODULE.byteLength);
assert.equal(harness.snapshot.sharedTwoPageSnapshotCount, 1);
assert.equal(harness.snapshot.sharedTwoPageBytes, PAGE);
assert.equal(harness.snapshot.bytes, PAGE + inputA.byteLength + MODULE.byteLength);

assert.equal(harness.compile({pc:pcB, input:inputB, page:pageA}), MODULE.byteLength);
assert.equal(harness.snapshot.twoPageEntries, 2);
assert.equal(harness.snapshot.sharedTwoPageSnapshotCount, 1,
  'same page base and full contents share one page copy');
assert.equal(harness.snapshot.sharedTwoPageBytes, PAGE);
assert.equal(harness.snapshot.bytes, PAGE + 2 * (inputA.byteLength + MODULE.byteLength));
const callsBeforeHit = harness.calls();
assert.equal(harness.compile({pc:pcB, input:inputB, page:pageA}), MODULE.byteLength);
assert.equal(harness.calls(), callsBeforeHit, 'a shared snapshot still validates and serves a hit');

// A changed current page is a COW version, while another PC can continue to
// refer to the original exact snapshot.
const pageB = pageA.slice();
pageB[177] ^= 0x80;
assert.equal(harness.compile({pc:pcB, input:inputB, page:pageB}), MODULE.byteLength);
assert.equal(harness.snapshot.sharedTwoPageSnapshotCount, 2);
assert.equal(harness.snapshot.sharedTwoPageBytes, 2 * PAGE);
assert.equal(harness.snapshot.jitMissTwoPageContentChanged, 1);
assert.equal(harness.compile({pc:0x7000n, input:Uint8Array.from([9, 8, 7, 6]), page:pageA}), MODULE.byteLength);
assert.equal(harness.snapshot.sharedTwoPageSnapshotCount, 2,
  'the old version is reused while an existing entry still owns it');

// Replacing the sole reference to a COW version releases its 4096-byte copy.
const pageC = pageB.slice();
pageC[178] ^= 0x20;
assert.equal(harness.compile({pc:pcB, input:inputB, page:pageC}), MODULE.byteLength);
assert.equal(harness.snapshot.sharedTwoPageSnapshotCount, 2);
assert.equal(harness.snapshot.sharedTwoPageBytes, 2 * PAGE);
assert.equal(harness.snapshot.bytes, 2 * PAGE + 3 * (inputA.byteLength + MODULE.byteLength));

// Same contents at another base must remain a separate keyed snapshot.
assert.equal(harness.compile({pc:0x8000n, pageBase:0xa000n, page:pageC}), MODULE.byteLength);
assert.equal(harness.snapshot.sharedTwoPageSnapshotCount, 3);
assert.equal(harness.snapshot.sharedTwoPageBytes, 3 * PAGE);
assert.ok(harness.snapshot.bytes <= harness.snapshot.maxPayloadBytes);
harness.snapshot.clear();
assert.equal(harness.snapshot.entries, 0);
assert.equal(harness.snapshot.bytes, 0);
assert.equal(harness.snapshot.sharedTwoPageSnapshotCount, 0);
assert.equal(harness.snapshot.sharedTwoPageBytes, 0);

// Page snapshots participate in the same hard payload ceiling. Distinct
// bases intentionally prevent sharing despite identical page contents.
const budget = makeHarness();
const budgetPage = new Uint8Array(PAGE).fill(0x52);
for (let i = 0; i < 2050; ++i) {
  assert.equal(budget.compile({
    pc:0x100000n + BigInt(i) * 4n,
    pageBase:0x20000n + BigInt(i) * BigInt(PAGE),
    page:budgetPage,
  }), MODULE.byteLength);
}
assert.ok(budget.snapshot.bytes <= budget.snapshot.maxPayloadBytes);
assert.ok(budget.snapshot.entries < 2050, 'unique page snapshots cause budget eviction');
assert.equal(budget.snapshot.sharedTwoPageSnapshotCount, budget.snapshot.twoPageEntries);
budget.snapshot.clear();
assert.equal(budget.snapshot.bytes, 0);
assert.equal(budget.snapshot.sharedTwoPageSnapshotCount, 0);

console.log('page snapshot sharing: PASS');
