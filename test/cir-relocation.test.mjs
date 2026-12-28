// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRelocationMemo} from '../js/trackb/cir-relocation.mjs';

const LOW_END = 1n << 47n;
const source = () => Uint8Array.of(0x90, 0x90);

// Header-only mock. Record bytes are never passed to an executor; the real
// exporter, not this fixture, certifies relocationMask for the record body.
function artifact(pc, term = 0, taken = 0n, records = 1, mask = [3, 7, 7][term] ?? 0) {
  const cir = new Uint8Array(40 + records * 16);
  const view = new DataView(cir.buffer);
  view.setUint32(0, 0x33524943, true);
  view.setUint32(4, cir.byteLength, true);
  view.setBigUint64(8, pc, true);
  view.setBigUint64(16, term === 1 && mask === 5 ? 0n : pc + 2n, true);
  view.setBigUint64(24, taken, true);
  view.setUint8(32, term);
  view.setUint8(33, term === 2 ? 4 : 0);
  view.setUint16(34, 1, true);
  view.setUint32(36, records, true);
  return {cir, consumedBytes:2, decoded:1, relocationMask:mask};
}
function header(cir) { return new DataView(cir.buffer, cir.byteOffset, cir.byteLength); }

test('relocates only certified single-block active targets and returns fresh copies', () => {
  const pc = 0x401020n, moved = pc + 0x2000n;
  for (const term of [0, 1, 2]) {
    const memo = createRelocationMemo();
    const input = source();
    const original = artifact(pc, term, term ? pc + 0x100n : 0n);
    assert(memo.remember(pc, input, 8, 64, 0, original));
    input[0] = 0; original.cir.fill(0);
    assert.equal(memo.lookup(pc, source(), 8, 64, 0), null, 'same PC uses the normal memo');
    const hit = memo.lookup(moved, source(), 8, 64, 0);
    assert(hit);
    assert.equal(hit.consumedBytes, 2);
    assert.equal(hit.decoded, 1);
    const view = header(hit.cir);
    assert.equal(view.getBigUint64(8, true), moved);
    assert.equal(view.getBigUint64(16, true), moved + 2n);
    assert.equal(view.getBigUint64(24, true), term ? moved + 0x100n : 0n);
    hit.cir.fill(0);
    assert.equal(header(memo.lookup(moved, source(), 8, 64, 0).cir).getBigUint64(8, true), moved);
    assert.equal(memo.lookup(moved + 1n, source(), 8, 64, 0), null, 'page offset differs');
    assert.equal(memo.lookup(moved, Uint8Array.of(0x90, 0x91), 8, 64, 0), null);
    assert.equal(memo.lookup(moved, source(), 7, 64, 0), null);
    assert.equal(memo.lookup(moved, source(), 8, 65, 0), null);
    assert.equal(memo.lookup(moved, source(), 8, 64, 1), null);
    assert.equal(memo.lookup(moved, source(), 8, 64, 2), null);
    memo.clear();
    assert.equal(memo.snapshot().entries, 0);
    assert.equal(memo.snapshot().bytes, 0);
  }
  const zeroFallthrough = createRelocationMemo();
  assert(zeroFallthrough.remember(pc, source(), 8, 64, 0, artifact(pc, 1, pc + 0x100n, 1, 5)));
  const movedJump = header(zeroFallthrough.lookup(moved, source(), 8, 64, 0).cir);
  assert.equal(movedJump.getBigUint64(16, true), 0n, 'mask 5 leaves the zero slot untouched');
  assert.equal(movedJump.getBigUint64(24, true), moved + 0x100n);
});

test('rejects missing certification, malformed headers and noncanonical targets', () => {
  const pc = 0x401020n, memo = createRelocationMemo();
  const reject = a => assert.equal(memo.remember(pc, source(), 8, 64, 0, a), null);
  reject({...artifact(pc), relocationMask:0});
  reject({...artifact(pc), relocationMask:7});
  reject({...artifact(pc, 1, pc + 4n), relocationMask:5});
  const wrongJumpNext = artifact(pc, 1, pc + 4n, 1, 5);
  wrongJumpNext.relocationMask = 7; reject(wrongJumpNext);
  reject({...artifact(pc), consumedBytes:3});
  reject({...artifact(pc), decoded:2});
  reject(artifact(pc, 3, pc + 4n));
  const wrongEntry = artifact(pc); header(wrongEntry.cir).setBigUint64(8, pc + 1n, true); reject(wrongEntry);
  const wrongNext = artifact(pc); header(wrongNext.cir).setBigUint64(16, pc + 9n, true); reject(wrongNext);
  const wrongSize = artifact(pc); header(wrongSize.cir).setUint32(36, 2, true); reject(wrongSize);
  const wrongMagic = artifact(pc); wrongMagic.cir[3] = 0x34; reject(wrongMagic);
  reject(artifact(pc, 2, LOW_END));
  reject(artifact(pc, 0, 1n));
  assert.equal(memo.remember(pc, source(), 8, 64, 3, artifact(pc)), null);
  assert.equal(memo.remember(0x401fffn, source(), 8, 64, 0, artifact(0x401fffn)), null,
    'source must fit one page');
  assert.equal(memo.snapshot().entries, 0);
});

test('rejects shifted targets outside the canonical low range', () => {
  const memo = createRelocationMemo(), pc = 0x100020n;
  assert(memo.remember(pc, source(), 8, 64, 1, artifact(pc, 2, 0x10n)));
  assert.equal(memo.lookup(0x20n, source(), 8, 64, 1), null, 'target underflow');
  const upper = createRelocationMemo();
  assert(upper.remember(pc, source(), 8, 64, 1, artifact(pc, 1, LOW_END - 16n)));
  assert.equal(upper.lookup(LOW_END - 4096n + 0x20n, source(), 8, 64, 1), null,
    'target overflow');
});

test('entry and payload budgets remain bounded', () => {
  const memo = createRelocationMemo();
  for (let i = 0; i < 4097; ++i) {
    const pc = 0x1000000n + BigInt(i) * 4096n + BigInt(i % 4094);
    const input = Uint8Array.of(i & 255, (i >>> 8) & 255);
    assert(memo.remember(pc, input, 8, 64, 0, artifact(pc)));
  }
  const state = memo.snapshot();
  assert.equal(state.entries, 4096);
  assert(state.bytes <= 4 * 1024 * 1024);
  assert(state.evictions >= 1);
});
