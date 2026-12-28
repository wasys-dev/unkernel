// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createLinkedPCOffsetObserver} from '../js/trackb/linked-pc-offset-observer.mjs';

const wasm = () => Uint8Array.of(0,97,115,109,1,0,0,0,1,2,3);
const key = (pc, tail=7) => ({pc,input:Uint8Array.of(1,2,3,4,5,6,tail),limit:8,pages:2});
const value = () => ({wasm:wasm(),decoded:2,consumed:4,exitOffset:2n});

test('only independently compiled outputs are counted; prefixes never authorize reuse', () => {
  const o = createLinkedPCOffsetObserver();
  const a = key(0x1100n), v = value();
  o.record(a,v);
  a.input.fill(0); v.wasm.fill(0);
  o.record(key(0x2200n,8),value());
  let s = o.snapshot();
  assert.equal(s.crossOffsetPrefix,1);
  assert.equal(s.crossOffsetExactPrefixOnly,1);
  assert.equal(s.crossOffsetExactFullWindow,0);
  const different = value(); different.wasm[10] ^= 1;
  o.record(key(0x3300n),different);
  s = o.snapshot();
  assert.equal(s.crossOffsetFullWindow,1);
  assert.equal(s.crossOffsetDifferentOutput,1);
  assert.equal(s.crossOffsetExactOutput,1); // other retained witness
  assert.equal(s.crossOffsetExactFullWindow,0);
  assert.equal(o.record(key(0x4400n),value()),undefined);
  assert.equal(o.snapshot().crossOffsetExactFullWindow,1);
  o.clear();
  assert.equal(o.snapshot().bytes,0);
  assert.equal(o.snapshot().records,0);
});

test('rejects invalid extents and shared views without retaining them', () => {
  const o = createLinkedPCOffsetObserver();
  o.record(key(0x1fffn),value());
  o.record({...key(0x1100n),input:new Uint8Array(new SharedArrayBuffer(7))},value());
  o.record(key(0x1100n),{...value(),exitOffset:-4095n});
  o.record(key(0x1100n),{...value(),wasm:new Uint8Array(8)});
  assert.equal(o.snapshot().invalid,4);
  assert.equal(o.snapshot().entries,0);
});
