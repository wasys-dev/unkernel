// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createExecution} from '../js/trackb/execution.mjs';
import {createColdBridge} from '../js/trackb/cir-bridge.mjs';
import {createRelocationMemo} from '../js/trackb/cir-relocation.mjs';

const INPUT = 128, COUNT = 64, OUTPUT = 4096, CAPACITY = 128, LIMIT = 24;
const MOV = Uint8Array.of(0x48, 0x89, 0xd8); // mov rax, rbx
const OTHER_MOV = Uint8Array.of(0x48, 0x89, 0xc8); // mov rax, rcx
const A = 0x401120n, B = A + 0x2000n, C = A + 0x4000n, D = A + 0x6000n;

// CIR3 header and one COPY (opcode 2, width 8, dst RAX, src ModRM.reg).
function movCir(pc, input) {
  assert.equal(input.length, 3);
  assert.equal(input[0], 0x48);
  assert.equal(input[1], 0x89);
  const cir = new Uint8Array(56);
  const view = new DataView(cir.buffer);
  view.setUint32(0, 0x33524943, true);
  view.setUint32(4, cir.length, true);
  view.setBigUint64(8, pc, true);
  view.setBigUint64(16, pc + 3n, true);
  view.setUint16(34, 1, true); // one guest instruction
  view.setUint32(36, 1, true); // one CIR3 record
  cir.set([2, 8, 0, (input[2] >> 3) & 7, 0, 0, 0, 0], 40);
  return cir;
}

function makeRig() {
  const memory = new WebAssembly.Memory({initial:2, maximum:2});
  let coldCalls = 0, fallbacks = 0, consumed = 0, gate = true, stage = 1, fault = null;
  const stages = [], profiles = [];
  const compiler = {
    supportsCirRelocation:true,
    compile(pc, input, limit, pages, options) {
      ++coldCalls;
      assert.equal(options.coldTrial, true);
      assert.equal(limit, LIMIT);
      assert.equal(pages, 2);
      profiles.push(options.coldReadOnly);
      consumed = fault === 'consumed' ? 2 : 3;
      const coldIR = movCir(pc, input);
      if (fault === 'bytes') coldIR[43] ^= 1;
      return {coldIR, telemetry:{decoded:fault === 'decoded' ? 2 : 1, relocationMask:3}};
    },
    getLastDecodedBytes() { return consumed; },
  };
  const kernel = {
    kwfex_abi10_cir_rebind_set_enabled:() => 1,
    kwfex_abi10_cir_set_enabled:() => 1,
    kwfex_abi10_cir_can_attempt:() => gate ? 1 : 0,
    kwfex_abi10_cir_stage_draft(pc, sourceBytes, output, length) {
      const cir = new Uint8Array(memory.buffer, Number(output), Number(length)).slice();
      const header = new DataView(cir.buffer);
      assert.equal(header.getUint32(0, true), 0x33524943);
      assert.equal(header.getBigUint64(8, true), pc);
      assert.equal(header.getBigUint64(16, true), pc + 3n);
      assert.equal(Number(sourceBytes), 3);
      stages.push({pc, cir});
      return stage;
    },
  };
  const createImports = () => ({
    compile_snapshot() { ++fallbacks; return -1; },
    compile_snapshot_2page() { ++fallbacks; return -1; },
    get_requested_branch_page() { return 0n; },
    take_consumed_bytes() { return 0; },
  });
  function request(target, pc, bytes = MOV) {
    new Uint8Array(memory.buffer, INPUT, bytes.length).set(bytes);
    const compile = target.compileSnapshot ?? target.compile_snapshot;
    return compile(pc, INPUT, bytes.length, COUNT, OUTPUT, CAPACITY, LIMIT);
  }
  function execution(options) {
    const vm = createExecution('hybrid', compiler, createImports, () => memory, () => kernel, options);
    assert.equal(vm.imports.mode0_enabled(), 1);
    return vm;
  }
  return {memory, compiler, kernel, createImports, request, execution, stages, profiles,
    coldCalls:() => coldCalls, fallbacks:() => fallbacks,
    gate:value => { gate = value; }, stage:value => { stage = value; }, fault:value => { fault = value; }};
}

test('exact hits precede relocation, and every reused draft is staged and authorized', () => {
  const rig = makeRig(), vm = rig.execution();
  const request = (pc, bytes) => rig.request(vm.imports, pc, bytes);
  assert.equal(request(A), -5);
  assert.equal(rig.coldCalls(), 1);
  assert.equal(vm.snapshot().relocationMemo.stored, 1);
  assert.equal(request(A), -5);
  assert.equal(rig.coldCalls(), 1, 'exact hit avoids compilation');
  const lookups = vm.snapshot().relocationMemo.lookups;
  assert.equal(request(B), -5);
  assert.equal(rig.coldCalls(), 1, 'different PC reuses the certified MOV');
  assert.equal(vm.snapshot().cold.relocationHits, 1);
  assert.equal(vm.snapshot().relocationMemo.lookups, lookups + 1);
  assert.deepEqual(rig.stages[2].cir, movCir(B, MOV));
  assert.equal(request(B), -5);
  assert.equal(vm.snapshot().relocationMemo.lookups, lookups + 1,
    'the relocated artifact was admitted to the exact memo');
  assert.equal(rig.stages.length, 4, 'even exact hits stage a new draft');

  rig.gate(false);
  assert.equal(request(C), -1);
  assert.equal(rig.stages.length, 4);
  assert.equal(vm.snapshot().relocationMemo.lookups, lookups + 1,
    'authorization rejection occurs before relocation lookup');
  rig.gate(true);
  rig.stage(0);
  const exactEntries = vm.snapshot().coldMemo.entries;
  assert.equal(request(D), -1);
  assert.equal(vm.snapshot().coldMemo.entries, exactEntries, 'rejected staging is not admitted');
  assert.equal(vm.snapshot().cold.relocationHits, 1);
  rig.stage(1);
  assert.equal(request(D), -5);
  assert.equal(vm.snapshot().cold.relocationHits, 2);

  assert.equal(request(C, OTHER_MOV), -5);
  assert.equal(rig.coldCalls(), 2, 'different instruction bytes compile normally');
  assert.deepEqual(rig.stages.at(-1).cir, movCir(C, OTHER_MOV));
  assert.equal(rig.fallbacks(), 2);
  vm.release();
  assert.equal(vm.snapshot().relocationMemo.entries, 0);
});

test('shadow recompiles and compares bytes, consumed length and decoded count', () => {
  for (const fault of [null, 'bytes', 'consumed', 'decoded']) {
    const rig = makeRig(), vm = rig.execution({shadowRelocation:true});
    assert.equal(rig.request(vm.imports, A), -5);
    rig.fault(fault);
    if (fault) {
      assert.throws(() => rig.request(vm.imports, B), /CIR relocation shadow mismatch/);
      assert.equal(rig.stages.length, 1, 'mismatches never stage');
      assert.equal(vm.snapshot().cold.relocationShadowFailures, 1);
    } else {
      assert.equal(rig.request(vm.imports, B), -5);
      assert.deepEqual(rig.stages[1].cir, movCir(B, MOV));
      assert.equal(vm.snapshot().cold.relocationShadowFailures, 0);
    }
    assert.equal(rig.coldCalls(), 2, 'shadow performs a real compile on the relocation hit');
    assert.equal(vm.snapshot().cold.relocationShadowChecks, 1);
    vm.release();
  }
});

test('Pre-RA shadow excludes post-RA producers and rejects a fallback at the destination', () => {
  for (const postAt of [0, 1, 2]) {
    const rig = makeRig();
    rig.compiler.getPreRAColdStats = () => {
      const totalRARuns = Number(postAt > 0 && rig.coldCalls() >= postAt);
      return {totalRARuns, exportHits:rig.coldCalls() - totalRARuns};
    };
    const bridge = createColdBridge({compiler:rig.compiler, memory:() => rig.memory,
      kernelExports:() => rig.kernel, trialEnabled:true, probe:true,
      relocationMemo:createRelocationMemo(), shadowRelocation:true, verifyPreRA:true});
    assert.equal(rig.request(bridge, A), -5);
    assert.equal(bridge.snapshot().preRAProducers, Number(postAt !== 1));
    if (postAt === 2) {
      assert.throws(() => rig.request(bridge, B), /shadow mismatch/);
      assert.equal(rig.stages.length, 1);
    } else {
      assert.equal(rig.request(bridge, B), -5);
      assert.equal(bridge.snapshot().preRAComparisons, Number(postAt === 0));
    }
    assert.equal(rig.coldCalls(), 2);
  }
});

test('read-only and ordinary profiles never share a relocation entry', () => {
  const rig = makeRig(), relocationMemo = createRelocationMemo();
  const bridge = readOnly => createColdBridge({compiler:rig.compiler, memory:() => rig.memory,
    kernelExports:() => rig.kernel, trialEnabled:true, probe:true, readOnly, relocationMemo,
    linkedFallback:() => -1, timingEnabled:false});
  const ordinary = bridge(false), readOnly = bridge(true);
  assert.equal(rig.request(ordinary, A), -5);
  assert.equal(rig.request(readOnly, B), -5);
  assert.equal(rig.coldCalls(), 2, 'the second profile cannot reuse the first');
  assert.deepEqual(rig.profiles, [false, true]);
  assert.equal(rig.request(ordinary, C), -5);
  assert.equal(rig.coldCalls(), 2);
  assert.equal(ordinary.snapshot().relocationHits, 1);
  assert.equal(readOnly.snapshot().relocationHits, 0);
});
