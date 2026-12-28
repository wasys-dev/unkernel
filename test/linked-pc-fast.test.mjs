// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createLinkedPCIndex} from '../js/trackb/linked-pc-index.mjs';
import {createLinkedPCReplay} from '../js/trackb/linked-pc-replay.mjs';
import {createLinkedMemo} from '../js/trackb/linked-memo.mjs';
import {createSnapshotImports} from '../js/trackb/snapshot-compiler.mjs';

const input = Uint8Array.of(1,2,3,4,5,6,7,8);
const value = () => ({wasm:Uint8Array.of(0,97,115,109,1,0,0,0,0,0), decoded:2, consumed:4, exitOffset:2n});
const key = pc => ({pc,input,limit:8,pages:1});

test('offset counts survive replacement, eviction and clear', () => {
  const index = createLinkedPCIndex({maxEntries:2, fastReject:true});
  assert(index.remember(key(0x1100n),value()));
  assert(index.remember(key(0x2100n),value()));
  assert(index.remember(key(0x3200n),value())); // evicts 0x1100
  assert.equal(index.lookup(key(0x4100n)).sourcePC,0x2100n);
  assert(index.remember(key(0x4300n),value())); // evicts 0x3200
  assert(index.remember(key(0x5400n),value())); // evicts 0x2100
  assert.equal(index.lookup(key(0x6100n)),null);
  assert.equal(index.snapshot().offsetMisses,1);
  assert(index.remember(key(0x7100n),value()));
  assert.equal(index.lookup(key(0x8100n)).sourcePC,0x7100n);
  index.clear();
  assert.equal(index.lookup(key(0x9100n)),null);
  assert.equal(index.snapshot().offsetMisses,2);
  assert(index.remember(key(0x1100n),value()));
  assert(index.remember(key(0x1100n),value())); // same-key replacement
  assert.equal(index.lookup(key(0x2100n)).sourcePC,0x1100n);
});

test('fast and ordinary replay make identical decisions under churn', () => {
  const a = createLinkedPCReplay({maxEntries:7,maxBytes:300});
  const b = createLinkedPCReplay({maxEntries:7,maxBytes:300,fastReject:true});
  for (let i=0;i<800;i++) {
    const pc = BigInt((i%13)*4096 + 0x1100 + ((i*7)%17)*16);
    const k = {...key(pc), input:Uint8Array.of(i%9,2,3,4,5,6,7,8)};
    if (i%3 === 0) assert.equal(a.remember(k,value()),b.remember(k,value()));
    else assert.deepEqual(a.lookup(k,64),b.lookup(k,64));
  }
  assert(b.snapshot().offsetMisses > 0);
});

test('owned handoff preserves original source through aliased output and consumes once', () => {
  const memory = new WebAssembly.Memory({initial:1});
  const ram = new Uint8Array(memory.buffer);
  const timing = {inputCopies:0,inputCopyMs:0,inputReuses:0,publishCalls:0,publishMs:0,
    lookupCalls:0,lookupMs:0,compileEligibleCalls:0,compileEligibleMs:0,
    compileOtherCalls:0,compileOtherMs:0,rememberCalls:0,rememberMs:0,
    memoInputCopies:0,memoInputCopyMs:0};
  let calls=0;
  const compiler = {linkedPCReplay:createLinkedPCReplay({fastReject:true}), linkedPCTiming:timing,
    getLastDecodedBytes:()=>4,
    compile(pc, bytes, limit, pages, options) {
      ++calls; assert.deepEqual(bytes,input); assert(options.linkedPC);
      return {block:value().wasm,telemetry:{decoded:2},exitOffset:2n};
    }};
  const imports = createSnapshotImports(compiler,()=>memory,{reuseOwnedInput:true});
  const memo = createLinkedMemo(imports,()=>memory,{twoPage:true,shortBlocks:true,timing});
  ram.set(input,32);
  // Output overwrites the guest input. The owned input must still contain
  // the original bytes for both relocation and ordinary memo entries.
  assert.equal(memo.imports.compile_snapshot(0x1100n,32n,8,96n,32n,64,8),10);
  ram.set(input,32);
  assert.equal(memo.imports.compile_snapshot(0x2100n,32n,8,96n,32n,64,8),10);
  ram.set(input,32);
  assert.equal(memo.imports.compile_snapshot(0x1100n,32n,8,96n,32n,64,8),10);
  assert.equal(calls,1);
  assert.equal(timing.inputCopies,0);
  assert.equal(timing.inputReuses,2);
  assert.equal(timing.memoInputCopies,2);
  assert.equal(timing.compileEligibleCalls,1);
  assert.equal(memo.snapshot.replayedOutputs,1);
});

for (const indexedHints of [false, true]) test('page request rechecks second page; indexed=' + indexedHints, () => {
  const memory = new WebAssembly.Memory({initial:2});
  const ram = new Uint8Array(memory.buffer);
  ram.set(input,32);
  ram[4096] = 11;
  let staged = null, calls = 0;
  const compiler = {
    stageBranchPage(base, page) { assert.equal(base,0x9000n); staged = page.slice(); },
    clearBranchPage() { staged = null; },
    getLastDecodedBytes:()=>4,
    compile(pc, bytes, limit, pages, options) {
      ++calls;
      if (options.branchPage && !staged) return {needBranchPage:0x9000n};
      const block = new Uint8Array(12);
      block[11] = staged?.[0] ?? 0;
      return {block,telemetry:{decoded:limit === 1 ? 1 : 3}};
    },
  };
  const imports = createSnapshotImports(compiler,()=>memory,{reuseOwnedInput:true});
  const memo = createLinkedMemo(imports,()=>memory,{twoPage:true,branchHints:true,shortBlocks:true,indexedHints});
  const single = limit => memo.imports.compile_snapshot(0x1100n,32n,8,9000n,16384n,64,limit);
  const two = () => memo.imports.compile_snapshot_2page(0x1100n,32n,8,0x9000n,4096n,4096,
    9000n,16384n,64,8,0x01000000);
  assert.equal(single(8),5);
  assert.equal(memo.imports.get_requested_branch_page(),0x9000n);
  assert.equal(two(),12);
  assert.equal(ram[16395],11);
  assert.equal(calls,2);
  assert.equal(single(8),5);
  assert.equal(memo.imports.get_requested_branch_page(),0x9000n);
  assert.equal(two(),12);
  assert.equal(calls,2);
  ram[4096] = 22;
  assert.equal(single(8),5);
  assert.equal(memo.imports.get_requested_branch_page(),0x9000n);
  assert.equal(two(),12);
  assert.equal(ram[16395],22);
  assert.equal(calls,3);
  ram[32] ^= 1;
  assert.equal(single(8),5);
  assert.equal(calls,4);
  assert.equal(single(1),12);
  assert.equal(calls,5);
  assert.equal(memo.snapshot.branchHintHits,2);
  if (indexedHints) {
    assert.equal(single(7),5);
    assert.equal(single(8),5); // the previous limit was replaced
    assert.equal(calls,7);
    memo.snapshot.clear();
    assert.equal(single(8),5);
    assert.equal(calls,8);
  }
});
