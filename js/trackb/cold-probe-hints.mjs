// SPDX-License-Identifier: MIT
import {sameBytes} from './same-bytes.mjs';

// A hint only chooses whether to try the optional cold exporter. It cannot
// supply code, metadata, addresses or permissions to the linked compiler.
// Scope to one VM and fixed compiler profile. Keep the entire first-page
// window so changed trailing instructions cannot match an earlier decline.
export function createColdProbeHints() {
  const slots = new Array(2048);
  let hits = 0, moved = 0, stores = 0, bytesHeld = 0;
  function index(pc, bytes) {
    // Direct mapped, at most 2048 * 4096 bytes. A hash collision can only
    // replace a hint. Alignment within a page stays invariant under ASLR.
    const prefix = (bytes[0] << 16) | (bytes[1] << 8) | bytes[2];
    return Math.imul(prefix ^ Number(pc & 4095n) ^ (bytes.length << 12), 0x9e3779b1) >>> 21;
  }
  function lookup(pc, bytes, limit, pages) {
    const hint = slots[index(pc, bytes)];
    if (!hint || hint.limit !== limit || hint.pages !== pages ||
        ((hint.pc ^ pc) & 4095n) !== 0n || !sameBytes(bytes, hint.bytes)) return false;
    ++hits;
    if (hint.pc !== pc) ++moved;
    return true;
  }
  function remember(pc, bytes, limit, pages, reason, op) {
    if (!bytes.length || bytes.length > 4096 || (pc & 4095n) + BigInt(bytes.length) > 4096n)
      return false;
    if (!(reason === 'unsupported_call_exit' && op === 'ExitFunction') &&
        !(reason === 'store_rip_before_non_exit' && op === 'WasmSyscall') &&
        !(reason === 'unsupported_ir_op' && (op === 'MemCpy' || op === 'MemSet'))) return false;
    const i = index(pc, bytes);
    const copy = Uint8Array.from(bytes);
    bytesHeld += copy.length - (slots[i]?.bytes.length ?? 0);
    slots[i] = {pc, bytes:copy, limit, pages};
    ++stores;
    return true;
  }
  return {lookup, remember, clear() { slots.fill(undefined); bytesHeld = 0; },
          snapshot() { return {hits, moved, stores, bytesHeld}; }};
}
