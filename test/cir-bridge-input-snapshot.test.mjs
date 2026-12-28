// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {createColdBridge} from '../js/trackb/cir-bridge.mjs';

function cirBytes(pc) {
  const cir = new Uint8Array(48);
  cir.set([0x43, 0x49, 0x52, 0x33]);
  const header = new DataView(cir.buffer);
  header.setUint32(4, cir.length, true);
  header.setBigUint64(8, pc, true);
  cir.fill(0x6a, 16);
  return cir;
}

function memoryWithInput(length = 64) {
  const memory = {buffer:new ArrayBuffer(65536)};
  const input = new Uint8Array(length);
  for (let i = 0; i < input.length; ++i) input[i] = (0x31 + i * 11) & 0xff;
  new Uint8Array(memory.buffer, 128, length).set(input);
  return {memory, input};
}

const originalSlice = Uint8Array.prototype.slice;
let slices = 0;
Uint8Array.prototype.slice = function(...args) {
  ++slices;
  return originalSlice.apply(this, args);
};
try {
  const {memory, input} = memoryWithInput();
  let gateCalls = 0;
  let linkedCalls = 0;
  const bridge = createColdBridge({
    compiler:{compile() { throw new Error('direct linked fallback must not compile locally'); }},
    memory:() => memory,
    kernelExports:() => ({kwfex_abi10_cir_can_attempt() { ++gateCalls; return 0; }}),
    trialEnabled:true,
    linkedFallback(_pc, ptr, length) {
      ++linkedCalls;
      assert.equal(ptr, 128);
      assert.equal(length, input.length);
      return 71;
    },
    timingEnabled:false,
  });

  slices = 0;
  assert.equal(bridge.compileSnapshot(0x401234n, 128, input.length, 64, 256, 96, 24), 71);
  assert.equal(slices, 0, 'gate-rejected linked fallback skips the byte copy');
  assert.equal(gateCalls, 1);

  assert.equal(bridge.compileSnapshot(0x401234n, 128, input.length, 64, 256, 96, 1), 71);
  assert.equal(slices, 0, 'single-instruction linked fallback skips the byte copy');
  assert.equal(bridge.compileSnapshot(0x401ff0n, 128, input.length, 64, 256, 96, 24), 71);
  assert.equal(slices, 0, 'page-crossing linked fallback skips the byte copy');
  assert.equal(gateCalls, 1, 'precheck rejects do not call the gate');
  assert.equal(linkedCalls, 3);

  assert.throws(() => bridge.compileSnapshot(0x401234n, 65530, 64, 64, 256, 96, 24),
    RangeError, 'the immediate input view still checks pointer and length bounds');
  assert.equal(slices, 0);

  // Accepted cold compilation snapshots before compiler code can alter guest
  // memory, and only after the read-only ABI10 gate accepts the request.
  const accepted = memoryWithInput();
  const before = Array.from(accepted.input);
  let seen;
  const acceptedBridge = createColdBridge({
    compiler:{
      compile(_pc, bytes) {
        seen = Array.from(bytes);
        new Uint8Array(accepted.memory.buffer, 128, accepted.input.length).fill(0);
        return {coldIR:cirBytes(0x402234n), telemetry:{decoded:1}};
      },
      getLastDecodedBytes() { return 32; },
    },
    memory:() => accepted.memory,
    kernelExports:() => ({
      kwfex_abi10_cir_can_attempt:() => 1,
      kwfex_abi10_cir_stage_draft:() => 1,
    }),
    trialEnabled:true,
    linkedFallback:() => 99,
    timingEnabled:false,
  });
  slices = 0;
  assert.equal(acceptedBridge.compileSnapshot(0x402234n, 128, accepted.input.length,
    64, 256, 96, 24), -5);
  assert.equal(slices, 1, 'accepted cold path takes one owned snapshot');
  assert.deepEqual(seen, before, 'compiler sees the pre-mutation input snapshot');

  if (typeof SharedArrayBuffer !== 'undefined') {
    const sharedMemory = {buffer:new SharedArrayBuffer(65536)};
    const sharedInput = memoryWithInput().input;
    new Uint8Array(sharedMemory.buffer, 128, sharedInput.length).set(sharedInput);
    const sharedBefore = Array.from(sharedInput);
    let sharedSeen;
    const sharedBridge = createColdBridge({
      compiler:{
        compile(_pc, bytes) {
          sharedSeen = Array.from(bytes);
          return {coldIR:cirBytes(0x404234n), telemetry:{decoded:1}};
        },
        getLastDecodedBytes() { return 32; },
      },
      memory:() => sharedMemory,
      kernelExports:() => ({
        kwfex_abi10_cir_can_attempt() {
          new Uint8Array(sharedMemory.buffer, 128, sharedInput.length).fill(0);
          return 1;
        },
        kwfex_abi10_cir_stage_draft:() => 1,
      }),
      trialEnabled:true,
      linkedFallback:() => 99,
      timingEnabled:false,
    });
    slices = 0;
    assert.equal(sharedBridge.compileSnapshot(0x404234n, 128, sharedInput.length,
      64, 256, 96, 24), -5);
    assert.equal(slices, 1, 'shared input retains an eager snapshot for concurrent writers');
    assert.deepEqual(sharedSeen, sharedBefore);
  }

  // Without a linked fallback, retain the eager snapshot even if the gate
  // mutates source memory before the local JIT fallback consumes it.
  const jit = memoryWithInput();
  const jitBefore = Array.from(jit.input);
  let jitSeen;
  const jitBridge = createColdBridge({
    compiler:{compile(_pc, bytes) {
      jitSeen = Array.from(bytes);
      return {block:Uint8Array.of(0xaa, 0xbb), telemetry:{decoded:1}};
    }},
    memory:() => jit.memory,
    kernelExports:() => ({kwfex_abi10_cir_can_attempt() {
      new Uint8Array(jit.memory.buffer, 128, jit.input.length).fill(0);
      return 0;
    }}),
    trialEnabled:true,
    timingEnabled:false,
  });
  slices = 0;
  assert.equal(jitBridge.compileSnapshot(0x403234n, 128, jit.input.length, 64, 256, 16, 24), 2);
  assert.equal(slices, 1, 'local JIT fallback preserves the eager snapshot');
  assert.deepEqual(jitSeen, jitBefore);
} finally {
  Uint8Array.prototype.slice = originalSlice;
}

console.log('CIR_BRIDGE_INPUT_SNAPSHOT_TEST_OK');
