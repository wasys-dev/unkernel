// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {createCirMemo} from '../js/trackb/cir-memo.mjs';
import {createColdBridge} from '../js/trackb/cir-bridge.mjs';

const pc = 0x401234n;
const limit = 24;
const pages = 1;
const input = Uint8Array.from({length:64}, (_, i) => (0x43 + i * 17) & 0xff);

function makeCir(seed = 0x6a) {
  const cir = new Uint8Array(48);
  cir.set([0x43, 0x49, 0x52, 0x33]);
  const header = new DataView(cir.buffer);
  header.setUint32(4, cir.length, true);
  header.setBigUint64(8, pc, true);
  cir.fill(seed, 16);
  return cir;
}

function seedMemo(memo) {
  assert.equal(memo.lookup(pc, input, limit, pages), null);
  assert(memo.remember(pc, input, limit, pages, {
    cir:makeCir(), consumedBytes:32, decoded:1,
  }));
}

const missMemo = createCirMemo();
assert.equal(missMemo.lookupCopyInto(pc, input, limit, pages, () => {
  throw new Error('miss must not prepare a destination');
}), null);
assert(missMemo.remember(pc, input, limit, pages, {
  cir:makeCir(), consumedBytes:32, decoded:1,
}), 'direct-lookup miss still captures bytes for remember');

const copyMemo = createCirMemo();
seedMemo(copyMemo);
const target = new Uint8Array(48);
const direct = copyMemo.lookupCopyInto(pc, input, limit, pages, entry => {
  assert.equal(entry.valid, true);
  assert.equal(entry.byteLength, 48);
  assert.equal(entry.consumedBytes, 32);
  assert.equal(entry.decoded, 1);
  assert.equal(Object.hasOwn(entry, 'cir'), false, 'memo-owned CIR is not exposed');
  return target;
});
assert.equal(direct.directCopied, true);
assert.deepEqual(target, makeCir());
assert.equal(copyMemo.lookupCopyInto(pc, input, limit, pages, () => input).directCopied,
  false, 'destination cannot alias the key input');
target.fill(0);
assert.deepEqual(copyMemo.lookup(pc, input, limit, pages).cir, makeCir(),
  'caller writes cannot mutate the cached CIR');

function memoryWithInput() {
  const memory = {buffer:new ArrayBuffer(65536)};
  new Uint8Array(memory.buffer, 128, input.length).set(input);
  return memory;
}

const memo = createCirMemo();
seedMemo(memo);
memo.lookup = () => { throw new Error('bridge used allocating lookup'); };
const memory = memoryWithInput();
let compileCalls = 0;
let staged;
const bridge = createColdBridge({
  compiler:{compile() { ++compileCalls; throw new Error('cached request compiled'); }},
  memory:() => memory,
  kernelExports:() => ({
    kwfex_abi10_cir_can_attempt:() => 1,
    kwfex_abi10_cir_stage_draft(_pc, consumed, outputPtr, length) {
      assert.equal(Number(consumed), 32);
      staged = new Uint8Array(memory.buffer, Number(outputPtr), Number(length)).slice();
      return 1;
    },
  }),
  trialEnabled:true,
  memo,
  timingEnabled:false,
});
assert.equal(bridge.compileSnapshot(pc, 128, input.length, 64, 256, 96, limit), -5);
assert.equal(compileCalls, 0);
assert.deepEqual(staged, makeCir());
assert.deepEqual(new Uint8Array(memory.buffer, 256, 48), makeCir());
assert.equal(bridge.snapshot().hits, 1);

// A failed pre-stage check must not write the output area before fallback.
const noStageMemo = createCirMemo();
seedMemo(noStageMemo);
const noStageMemory = memoryWithInput();
new Uint8Array(noStageMemory.buffer, 256, 96).fill(0x5c);
let fallbackCalls = 0;
const noStageBridge = createColdBridge({
  compiler:{compile() { throw new Error('stage-missing cache hit must not compile'); }},
  memory:() => noStageMemory,
  kernelExports:() => ({kwfex_abi10_cir_can_attempt:() => 1}),
  trialEnabled:true,
  linkedFallback() { ++fallbackCalls; return 77; },
  memo:noStageMemo,
  timingEnabled:false,
});
assert.equal(noStageBridge.compileSnapshot(pc, 128, input.length, 64, 256, 96, limit), 77);
assert.equal(fallbackCalls, 1);
assert.deepEqual(new Uint8Array(noStageMemory.buffer, 256, 96), new Uint8Array(96).fill(0x5c));
assert.equal(noStageBridge.snapshot().failureReasons.stage_missing, 1);

console.log('CIR_STREAM_COPY_TEST_OK');
