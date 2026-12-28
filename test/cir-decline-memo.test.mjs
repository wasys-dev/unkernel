// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {createCirDeclineMemo} from '../js/trackb/cir-decline-memo.mjs';

const bytes = Uint8Array.from([0x48, 0x89, 0xc0, 0xc3]);
const reason = 'unsupported_call_exit';
const op = 'ExitFunction';
const memo = createCirDeclineMemo();

assert.equal(memo.remember(0x0000000100000042n, bytes, 12, 32, reason, op), true);
assert.equal(memo.lookup(0x0000000100000042n, bytes, 12, 32), true);
assert.equal(memo.lookup(0x0000000000000042n, bytes, 12, 32), false,
  'PCs with equal low 32 bits must remain distinct');
assert.equal(memo.lookup(0x0000000100000042n, bytes, 13, 32), false);
assert.equal(memo.lookup(0x0000000100000042n, bytes, 12, 33), false);
assert.equal(memo.lookup(0x0000000100000042n, Uint8Array.from([0x48, 0x89, 0xc1, 0xc3]), 12, 32), false);

// Stored bytes are owned by the memo; later source mutation cannot alter a hit.
bytes[1] ^= 0xff;
assert.equal(memo.lookup(0x0000000100000042n, Uint8Array.from([0x48, 0x89, 0xc0, 0xc3]), 12, 32), true);

assert.equal(memo.remember(0x101n, Uint8Array.of(0xc3), 4, 2, 'need_page', ''), false);
assert.equal(memo.remember(0x102n, Uint8Array.of(0xc3), 4, 2, 'fault', ''), false);
assert.equal(memo.remember(0x103n, Uint8Array.of(0xc3), 4, 2, 'unknown', ''), false);
assert.equal(memo.remember(0x104n, Uint8Array.of(0xc3), 4, 2, 'unsupported_call_exit', 'Call'), false);
assert.equal(memo.remember(0x105n, Uint8Array.of(0xc3), 4, 2, 'unsupported_ir_op', 'Add'), true);
assert.equal(memo.lookup(0x105n, Uint8Array.of(0xc3), 4, 2), true);

// Same-PC changes replace the prior key. LRU capacity and byte bound are exact.
const bounded = createCirDeclineMemo({maxEntries:2, maxBytes:5});
const put = (pc, arr) => bounded.remember(BigInt(pc), Uint8Array.from(arr), 3, 1,
  'unsupported_alu_op', 'Add');
assert.equal(put(1, [1, 2]), true);
assert.equal(put(2, [3, 4]), true);
assert.equal(bounded.lookup(1n, Uint8Array.of(1, 2), 3, 1), true); // refresh PC 1
assert.equal(put(3, [5, 6]), true); // evicts PC 2
assert.equal(bounded.lookup(2n, Uint8Array.of(3, 4), 3, 1), false);
assert.equal(bounded.lookup(1n, Uint8Array.of(1, 2), 3, 1), true);
assert.equal(put(1, [9, 8, 7]), true); // replaces PC 1 and evicts to fit
assert.equal(bounded.lookup(1n, Uint8Array.of(9, 8, 7), 3, 1), true);
assert.equal(put(9, [1, 2, 3, 4, 5, 6]), false); // over byte cap
assert.equal(bounded.snapshot().bytes <= 5, true);
assert.equal(bounded.snapshot().entries <= 2, true);
const beforeClear = bounded.snapshot().entries;
assert.equal(bounded.clear(), beforeClear);
assert.equal(bounded.snapshot().entries, 0);

const byteBounded = createCirDeclineMemo({maxEntries:8, maxBytes:3});
assert.equal(byteBounded.remember(1n, Uint8Array.of(1, 2), 2, 1, 'unsupported_alu_op', 'Add'), true);
assert.equal(byteBounded.remember(2n, Uint8Array.of(3, 4), 2, 1, 'unsupported_alu_op', 'Add'), true);
assert.equal(byteBounded.snapshot().bytes, 2, 'byte budget evicts the older payload');
assert.equal(byteBounded.lookup(1n, Uint8Array.of(1, 2), 2, 1), false);
assert.equal(byteBounded.lookup(2n, Uint8Array.of(3, 4), 2, 1), true);

const readonly = createCirDeclineMemo({readOnly:true});
assert.equal(readonly.remember(7n, Uint8Array.of(0xc3), 4, 1,
  'unsupported_ret_exit', 'ExitFunction'), true);
assert.equal(memo.lookup(7n, Uint8Array.of(0xc3), 4, 1), false,
  'read-only and read-write bridge profiles use separate memo instances');

console.log('cir decline memo: PASS');
