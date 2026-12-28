// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {createLinkedMemo} from '../js/trackb/linked-memo.mjs';

const PAGE = 4096;
const FLAG = 0x01000000;
const INPUT = 0x100;
const COUNT = 0x2000;
const PAGE_PTR = 0x3000;
const OUTPUT = 0x10000;
const MiB = 1024 * 1024;

function harness(options, large = false) {
  const initial = large ? 128 : 2;
  const memory = new WebAssembly.Memory({initial, maximum:initial});
  let singles = 0;
  let doubles = 0;
  let consumed = 0;
  let requested = 0n;
  function emit(inputPtr, inputLength, countPtr, outputPtr, capacity) {
    consumed = 0;
    requested = 0n;
    const first = new Uint8Array(memory.buffer, inputPtr, inputLength)[0];
    if (first === 0xe2) {
      requested = 0x9000n;
      return 5;
    }
    const length = large ? (first === 0xfa ? 6 * MiB : MiB) : 12;
    if (capacity < length) return 0;
    new Uint8Array(memory.buffer, outputPtr, length).fill(0x5a);
    new DataView(memory.buffer).setUint32(countPtr, 2, true);
    consumed = inputLength;
    return length;
  }
  const original = {
    compile_snapshot(pc, inputPtr, inputLength, countPtr, outputPtr, capacity) {
      ++singles;
      return emit(inputPtr, inputLength, countPtr, outputPtr, capacity);
    },
    compile_snapshot_2page(pc, inputPtr, inputLength, base, pagePtr, pageLength,
      countPtr, outputPtr, capacity) {
      ++doubles;
      assert.equal(pageLength, PAGE);
      return emit(inputPtr, inputLength, countPtr, outputPtr, capacity);
    },
    take_consumed_bytes() {
      const value = consumed;
      consumed = 0;
      return value;
    },
    get_requested_branch_page() {
      const value = requested;
      requested = 0n;
      return value;
    },
  };
  const {imports, snapshot} = createLinkedMemo(original, () => memory, options);
  function single(pc, bytes = Uint8Array.of(1, 2, 3, 4)) {
    new Uint8Array(memory.buffer, INPUT, bytes.length).set(bytes);
    return imports.compile_snapshot(pc, INPUT, bytes.length, COUNT, OUTPUT, large ? 6 * MiB : 64, 8);
  }
  function double(pc, page) {
    new Uint8Array(memory.buffer, INPUT, 4).set([1, 2, 3, 4]);
    new Uint8Array(memory.buffer, PAGE_PTR, PAGE).set(page);
    return imports.compile_snapshot_2page(pc, INPUT, 4, 0xa000n, PAGE_PTR, PAGE,
      COUNT, OUTPUT, 64, 8, FLAG);
  }
  function accounting() {
    assert.equal(snapshot.entries, snapshot.probationEntries + snapshot.protectedEntries);
    assert.equal(snapshot.bytes, snapshot.probationBytes + snapshot.protectedBytes);
    assert.ok(snapshot.bytes <= snapshot.maxPayloadBytes);
    assert.ok(snapshot.entries <= snapshot.maxEntries);
    assert.ok(snapshot.protectedBytes <= snapshot.protectedMaxBytes);
    assert.ok(snapshot.protectedEntries <= snapshot.protectedMaxEntries);
  }
  return {imports, snapshot, single, double, accounting, singles:() => singles, doubles:() => doubles};
}

assert.equal(harness({}).snapshot.segmentedEnabled, false);
const h = harness({twoPage:true, branchHints:true, segmented:true});
assert.equal(h.single(0x5000n), 12);
assert.equal(h.snapshot.probationEntries, 1);
assert.equal(h.single(0x5000n), 12);
assert.equal(h.singles(), 1);
assert.equal(h.snapshot.protectedEntries, 1);

const branchBytes = Uint8Array.of(0xe2, 2, 3, 4);
assert.equal(h.single(0x6000n, branchBytes), 5);
assert.equal(h.imports.get_requested_branch_page(), 0x9000n);
assert.equal(h.single(0x6000n, branchBytes), 5);
assert.equal(h.imports.get_requested_branch_page(), 0x9000n);
assert.equal(h.snapshot.branchHintHits, 1);
assert.equal(h.snapshot.protectedEntries, 2, 'a validated branch hint can promote');

const page = new Uint8Array(PAGE).fill(0x45);
assert.equal(h.double(0x7000n, page), 12);
assert.equal(h.double(0x7000n, page), 12);
assert.equal(h.doubles(), 1);
assert.equal(h.snapshot.protectedEntries, 3, 'a validated two-page hit can promote');
page[123] ^= 1;
assert.equal(h.double(0x7000n, page), 12);
assert.equal(h.doubles(), 2, 'changed staged bytes must compile again');
assert.equal(h.snapshot.protectedEntries, 2, 'replacement returns to probation');
assert.equal(h.snapshot.probationEntries, 1);
assert.equal(h.double(0x7000n, page), 12);
assert.equal(h.single(0x5000n, Uint8Array.of(1, 2, 3, 5)), 12);
assert.equal(h.snapshot.protectedEntries, 2, 'changed first-page bytes cannot retain protection');
const beforeBranchChange = h.singles();
assert.equal(h.single(0x6000n, Uint8Array.of(0xe2, 2, 3, 5)), 5);
assert.equal(h.singles(), beforeBranchChange + 1, 'changed hint bytes reach the compiler');
assert.equal(h.snapshot.protectedEntries, 1, 'a replaced hint also returns to probation');
h.accounting();
h.snapshot.clear();
h.accounting();
assert.equal(h.snapshot.entries, 0);

// A stream of first-seen PCs evicts probation before a reused hot block.
const churn = harness({segmented:true});
assert.equal(churn.single(0x10000n), 12);
assert.equal(churn.single(0x10000n), 12);
for (let i = 0; i < 4096; ++i) assert.equal(churn.single(0x20000n + 4n * BigInt(i)), 12);
assert.equal(churn.snapshot.probationEvictions, 1);
assert.equal(churn.snapshot.protectedEvictions, 0);
const beforeHot = churn.singles();
assert.equal(churn.single(0x10000n), 12);
assert.equal(churn.singles(), beforeHot, 'one-use entries do not flush the protected block');
churn.accounting();

// The entry ceiling and byte ceiling independently demote old protected items.
const countBound = harness({segmented:true});
for (let i = 0; i <= countBound.snapshot.protectedMaxEntries; ++i) {
  const pc = 0x100000n + 4n * BigInt(i);
  assert.equal(countBound.single(pc), 12);
  assert.equal(countBound.single(pc), 12);
}
assert.equal(countBound.snapshot.segmentDemotions, 1);
assert.equal(countBound.snapshot.protectedEntries, countBound.snapshot.protectedMaxEntries);
countBound.accounting();

const byteBound = harness({segmented:true}, true);
for (let i = 0; i < 6; ++i) {
  const pc = 0x300000n + 4n * BigInt(i);
  assert.equal(byteBound.single(pc), MiB);
  assert.equal(byteBound.single(pc), MiB);
}
assert.equal(byteBound.snapshot.segmentDemotions, 1, 'the byte cap applies before the entry cap');
// A large first-seen entry exhausts probation, then falls back to protected.
assert.equal(byteBound.single(0x400000n, Uint8Array.of(0xfa, 2, 3, 4)), 6 * MiB);
assert.ok(byteBound.snapshot.probationEvictions > 0);
assert.ok(byteBound.snapshot.protectedEvictions > 0);
byteBound.accounting();

// Separate memo instances never share entries or admission state.
const other = harness({segmented:true});
assert.equal(other.single(0x10000n), 12);
assert.equal(other.singles(), 1);
assert.equal(other.snapshot.protectedEntries, 0);
console.log('segmented LRU mock: PASS');
