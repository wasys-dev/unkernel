// SPDX-License-Identifier: MIT
import {sameBytes} from './same-bytes.mjs';

const MAX_ENTRIES = 4096;
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const MAX_RECENT_EVICTED_KEYS = 16384;
const MAX_SINGLE_PAGE_INPUT = 4096;
const TWO_PAGE_BRANCH_FLAG = 0x01000000;
const TWO_PAGE_BYTES = 4096;
const PAGE_SIZE = 4096;
const MEMORY_PAGE_SIZE = 65536;
const MAX_GUEST_PC = 1n << 47n;

function unsignedInteger(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > 0xffffffffn) return null;
    return Number(value);
  }
  return Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff ? value : null;
}

function unsignedFlags(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > 0xffffffffn) return null;
    return Number(value);
  }
  if (!Number.isSafeInteger(value) || value < -0x80000000 || value > 0xffffffff) return null;
  return value >>> 0;
}

function guestPc(value) {
  if (typeof value === 'bigint') return value >= 0n && value < MAX_GUEST_PC ? value : null;
  if (!Number.isSafeInteger(value) || value < 0) return null;
  const pc = BigInt(value);
  return pc < MAX_GUEST_PC ? pc : null;
}

function returnedLength(status) {
  if (typeof status === 'bigint') {
    if (status < 0n || status > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(status);
  }
  return Number.isSafeInteger(status) ? status : null;
}

function consumedLength(value) {
  const number = returnedLength(value);
  return number !== null && number >= 0 && number <= 0xffffffff ? number : 0;
}

function equalViewToCopy(view, copy) {
  return view.byteLength === copy.byteLength && sameBytes(view, copy);
}

// A single-page entry is keyed by PC; a two-page entry by PC and staged-page
// base. Hits compare current guest bytes; owned input copies are made before
// compilation can overwrite an aliased source region.
export function createLinkedMemo(imports, getMemory, {
  twoPage = false,
  branchHints = false,
  expanded = false,
  observeEvictedKeys = false,
  segmented = false,
} = {}) {
  if (!imports || typeof imports.compile_snapshot !== 'function') {
    throw new TypeError('createLinkedMemo requires compile_snapshot');
  }
  if (typeof getMemory !== 'function') throw new TypeError('createLinkedMemo requires getMemory');
  if (typeof twoPage !== 'boolean') throw new TypeError('twoPage must be a boolean');
  if (typeof branchHints !== 'boolean') throw new TypeError('branchHints must be a boolean');
  if (branchHints && !twoPage) throw new TypeError('branchHints requires twoPage:true');
  if (typeof expanded !== 'boolean') throw new TypeError('expanded must be a boolean');
  if (typeof observeEvictedKeys !== 'boolean') throw new TypeError('observeEvictedKeys must be a boolean');
  if (typeof segmented !== 'boolean') throw new TypeError('segmented must be a boolean');
  const maxEntries = expanded ? 16384 : MAX_ENTRIES;
  // CI branch only. Keep the key count, replacement policy and validation fixed.
  const limitMiB = typeof process !== 'undefined' && process.env?.WAFEX_CI_LINKED_MIB != null
    ? Number(process.env.WAFEX_CI_LINKED_MIB) : 32;
  if (![16, 32, 48, 64].includes(limitMiB)) throw new RangeError('unexpected CI linked memo budget');
  // The experimental policy never exceeds the 32 MiB expanded budget,
  // even if a separate CI budget experiment requests a larger limit.
  const maxPayloadBytes = expanded
    ? (segmented ? Math.min(limitMiB, 32) : limitMiB) * 1024 * 1024
    : MAX_PAYLOAD_BYTES;

  const compileSinglePage = imports.compile_snapshot;
  const compileTwoPageOriginal = imports.compile_snapshot_2page;
  if (twoPage && typeof compileTwoPageOriginal !== 'function') {
    throw new TypeError('twoPage memoization requires compile_snapshot_2page');
  }
  const takeConsumedBytes = imports.take_consumed_bytes;
  const getRequestedBranchPage = imports.get_requested_branch_page;
  if (branchHints && typeof getRequestedBranchPage !== 'function') {
    throw new TypeError('branchHints requires get_requested_branch_page');
  }
  const entries = new Map();
  let lruHead = null;
  let lruTail = null;
  // In segmented mode the original list is probationary. A validated hit
  // promotes an entry to the protected list; new entries always start cold.
  let protectedHead = null;
  let protectedTail = null;
  let protectedEntries = 0;
  let protectedBytes = 0;
  const protectedEntryLimit = Math.floor(maxEntries * 3 / 4);
  const protectedByteLimit = Math.floor(maxPayloadBytes * 3 / 4);
  const segmentCounts = segmented ? {
    promotions:0, demotions:0, deferredPromotions:0,
    probationEvictions:0, protectedEvictions:0,
  } : null;
  let payloadBytes = 0;
  let hits = 0;
  let misses = 0;
  let bypasses = 0;
  let twoPageHits = 0;
  let twoPageMisses = 0;
  let twoPageBypasses = 0;
  let twoPageEntryCount = 0;
  let branchHintHits = 0;
  let branchHintMisses = 0;
  let branchHintBypasses = 0;
  let branchHintEntryCount = 0;
  // These JIT miss counters exclude status-5 branch-page requests. A miss is
  // classified after the compiler returns so control requests don't pollute
  // the regular compiled-module statistics.
  let jitMissKeyAbsent = 0;
  let jitMissInputChanged = 0;
  let jitMissContextChanged = 0;
  let jitMissTwoPageContentChanged = 0;
  let jitMissOutputCapacity = 0;
  let jitMissOutputUnavailable = 0;
  let capacityEvictions = 0;
  // Optional diagnostics only. Keep the memo's existing key (PC, or
  // PC + page-two base), never input bytes, module bytes or output pointers.
  // Insertion order tracks the most recent capacity evictions.
  const recentEvictedKeys = observeEvictedKeys ? new Set() : null;
  const evictionObservation = observeEvictedKeys ? {
    singlePage:{inRecent:0, notInRecent:0},
    twoPage:{inRecent:0, notInRecent:0},
  } : null;
  let pendingConsumedBytes = 0;
  let pendingBranchPage = 0n;

  function clearPending() {
    pendingConsumedBytes = 0;
    pendingBranchPage = 0n;
  }

  function captureAfterCall(status) {
    pendingBranchPage = typeof getRequestedBranchPage === 'function'
      ? Reflect.apply(getRequestedBranchPage, imports, [])
      : 0n;
    const length = returnedLength(status);
    // 5 requests a branch page. Negative/zero statuses and all control results
    // carry no reusable module or consumed-byte telemetry.
    if (length !== null && length >= 8 && length !== 5 && typeof takeConsumedBytes === 'function') {
      pendingConsumedBytes = consumedLength(Reflect.apply(takeConsumedBytes, imports, []));
    }
  }

  function requestContext(args, memoryOverride = null) {
    const [pcArg, inputPtrArg, inputLengthArg, countPtrArg, outputPtrArg, capacityArg, limitArg] = args;
    const pc = guestPc(pcArg);
    const inputPtr = unsignedInteger(inputPtrArg);
    const inputLength = unsignedInteger(inputLengthArg);
    const countPtr = unsignedInteger(countPtrArg);
    const outputPtr = unsignedInteger(outputPtrArg);
    const capacity = unsignedInteger(capacityArg);
    const limit = unsignedInteger(limitArg);
    if (pc === null || inputPtr === null || inputLength === null || countPtr === null ||
        outputPtr === null || capacity === null || limit === null || limit <= 1 ||
        inputLength === 0 || inputLength > MAX_SINGLE_PAGE_INPUT ||
        inputLength > PAGE_SIZE - Number(pc & 4095n)) return null;

    const memory = memoryOverride ?? getMemory();
    if (!memory || !memory.buffer) return null;
    const buffer = memory.buffer;
    const memoryBytes = buffer.byteLength;
    if (memoryBytes <= 0 || memoryBytes % MEMORY_PAGE_SIZE !== 0) return null;
    let input;
    try {
      input = new Uint8Array(buffer, inputPtr, inputLength);
    } catch {
      return null;
    }
    return {
      memory,
      buffer,
      pc,
      input,
      inputLength,
      countPtr,
      outputPtr,
      capacity,
      limit,
      pages: memoryBytes / MEMORY_PAGE_SIZE,
    };
  }

  // A branch hint has no output buffer or decoded-count side effect. Validate
  // only the PC, full input span, instruction limit, and memory-page count.
  function requestBranchHintContext(args) {
    const [pcArg, inputPtrArg, inputLengthArg, , , , limitArg] = args;
    const pc = guestPc(pcArg);
    const inputPtr = unsignedInteger(inputPtrArg);
    const inputLength = unsignedInteger(inputLengthArg);
    const limit = unsignedInteger(limitArg);
    if (pc === null || inputPtr === null || inputLength === null || limit === null || limit <= 1 ||
        inputLength === 0 || inputLength > MAX_SINGLE_PAGE_INPUT ||
        inputLength > PAGE_SIZE - Number(pc & 4095n)) return null;

    const memory = getMemory();
    if (!memory || !memory.buffer) return null;
    const buffer = memory.buffer;
    const memoryBytes = buffer.byteLength;
    if (memoryBytes <= 0 || memoryBytes % MEMORY_PAGE_SIZE !== 0) return null;
    let input;
    try {
      input = new Uint8Array(buffer, inputPtr, inputLength);
    } catch {
      return null;
    }
    return {memory, buffer, pc, input, inputLength, limit, pages: memoryBytes / MEMORY_PAGE_SIZE};
  }

  function requestTwoPageContext(args) {
    const [pcArg, inputPtrArg, inputLengthArg, pageBaseArg, pagePtrArg, pageLengthArg,
      countPtrArg, outputPtrArg, capacityArg, limitArg, flagsArg] = args;
    const flags = unsignedFlags(flagsArg);
    if (flags === null || (flags & TWO_PAGE_BRANCH_FLAG) === 0) return null;

    const context = requestContext([
      pcArg, inputPtrArg, inputLengthArg, countPtrArg, outputPtrArg, capacityArg, limitArg,
    ]);
    const pageBase = guestPc(pageBaseArg);
    const pagePtr = unsignedInteger(pagePtrArg);
    const pageLength = unsignedInteger(pageLengthArg);
    if (!context || pageBase === null || pageBase === 0n || (pageBase & 4095n) !== 0n ||
        pagePtr === null || pageLength !== TWO_PAGE_BYTES) return null;

    let page;
    try {
      page = new Uint8Array(context.buffer, pagePtr, pageLength);
    } catch {
      return null;
    }
    return {...context, pageBase, pagePtr, pageLength, flags, page};
  }

  function detachProbation(entry) {
    if (entry.prev) entry.prev.next = entry.next;
    else lruHead = entry.next;
    if (entry.next) entry.next.prev = entry.prev;
    else lruTail = entry.prev;
  }

  function appendProbation(entry) {
    entry.protected = false;
    entry.prev = lruTail;
    entry.next = null;
    if (lruTail) lruTail.next = entry;
    else lruHead = entry;
    lruTail = entry;
  }

  function detachProtected(entry) {
    if (entry.prev) entry.prev.next = entry.next;
    else protectedHead = entry.next;
    if (entry.next) entry.next.prev = entry.prev;
    else protectedTail = entry.prev;
    --protectedEntries;
    protectedBytes -= entry.payloadBytes;
  }

  function appendProtected(entry) {
    entry.protected = true;
    entry.prev = protectedTail;
    entry.next = null;
    if (protectedTail) protectedTail.next = entry;
    else protectedHead = entry;
    protectedTail = entry;
    ++protectedEntries;
    protectedBytes += entry.payloadBytes;
  }

  function touchSegmented(entry) {
    if (entry.protected) {
      if (entry !== protectedTail) {
        detachProtected(entry);
        appendProtected(entry);
      }
      return;
    }
    let fits = protectedEntries < protectedEntryLimit &&
      entry.payloadBytes <= protectedByteLimit - protectedBytes;
    if (!fits && protectedHead &&
        protectedEntries - 1 < protectedEntryLimit &&
        entry.payloadBytes <= protectedByteLimit - (protectedBytes - protectedHead.payloadBytes)) {
      // At most one demotion per hit. An oversized candidate stays on the
      // probation list rather than scanning the protected list.
      const demoted = protectedHead;
      detachProtected(demoted);
      appendProbation(demoted);
      ++segmentCounts.demotions; fits = true;
    }
    if (fits) {
      detachProbation(entry);
      appendProtected(entry);
      ++segmentCounts.promotions;
    } else {
      ++segmentCounts.deferredPromotions;
      if (entry !== lruTail) {
        detachProbation(entry);
        appendProbation(entry);
      }
    }
  }

  function touch(entry) {
    if (segmented) {
      touchSegmented(entry);
      return;
    }
    if (entry === lruTail) return;
    if (entry.prev) entry.prev.next = entry.next;
    else lruHead = entry.next;
    if (entry.next) entry.next.prev = entry.prev;
    entry.prev = lruTail;
    entry.next = null;
    if (lruTail) lruTail.next = entry;
    else lruHead = entry;
    lruTail = entry;
  }

  function removeEntry(key) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    if (segmented && entry.protected) detachProtected(entry);
    else detachProbation(entry);
    entry.prev = null;
    entry.next = null;
    payloadBytes -= entry.payloadBytes;
    if (entry.kind === 'two-page') --twoPageEntryCount;
    if (entry.kind === 'branch-hint') --branchHintEntryCount;
  }

  function evictOldest() {
    const oldest = lruHead ?? (segmented ? protectedHead : null);
    if (!oldest) return false;
    if (segmented) {
      if (oldest.protected) ++segmentCounts.protectedEvictions;
      else ++segmentCounts.probationEvictions;
    }
    if (recentEvictedKeys && (oldest.kind === 'single' || oldest.kind === 'two-page')) {
      const key = oldest.key;
      recentEvictedKeys.delete(key);
      recentEvictedKeys.add(key);
      if (recentEvictedKeys.size > MAX_RECENT_EVICTED_KEYS) {
        recentEvictedKeys.delete(recentEvictedKeys.values().next().value);
      }
    }
    removeEntry(oldest.key);
    ++capacityEvictions;
    return true;
  }

  function tryHit(key, context, twoPageContext = null) {
    const activeBuffer = context.memory.buffer;
    if (!activeBuffer || activeBuffer.byteLength !== context.pages * MEMORY_PAGE_SIZE) {
      return 'context';
    }
    const entry = entries.get(key);
    if (!entry || entry.kind !== (twoPageContext ? 'two-page' : 'single')) {
      return 'key';
    }
    if (entry.limit !== context.limit || entry.pages !== context.pages ||
        (twoPageContext && (entry.pageBase !== twoPageContext.pageBase ||
          entry.pageLength !== twoPageContext.pageLength || entry.flags !== twoPageContext.flags))) {
      return 'context';
    }
    if (entry.input.byteLength !== context.inputLength || !equalViewToCopy(context.input, entry.input)) {
      return 'input';
    }
    if (entry.wasm.byteLength > context.capacity) return 'capacity';
    if (twoPageContext && (entry.page.byteLength !== twoPageContext.pageLength ||
        !equalViewToCopy(twoPageContext.page, entry.page))) {
      return 'page';
    }

    let output;
    let countView;
    try {
      output = new Uint8Array(activeBuffer, context.outputPtr, entry.wasm.byteLength);
      countView = new DataView(activeBuffer);
      if (context.countPtr > activeBuffer.byteLength - 4) return 'output';
    } catch {
      return 'output';
    }
    output.set(entry.wasm);
    countView.setUint32(context.countPtr, entry.decoded, true);
    pendingConsumedBytes = entry.consumed;
    pendingBranchPage = 0n;
    touch(entry);
    ++hits;
    if (twoPageContext) ++twoPageHits;
    return entry.wasm.byteLength;
  }

  function recordJitMiss(reason, key, twoPageContext) {
    if (reason === 'key') {
      ++jitMissKeyAbsent;
      if (recentEvictedKeys) {
        const counts = twoPageContext ? evictionObservation.twoPage : evictionObservation.singlePage;
        if (recentEvictedKeys.has(key)) ++counts.inRecent;
        else ++counts.notInRecent;
      }
    } else if (reason === 'input') ++jitMissInputChanged;
    else if (reason === 'context') ++jitMissContextChanged;
    else if (reason === 'page') ++jitMissTwoPageContentChanged;
    else if (reason === 'capacity') ++jitMissOutputCapacity;
    else if (reason === 'output') ++jitMissOutputUnavailable;
  }

  function branchHintKey(context) {
    return `branch-hint:${context.pc.toString(16)}:${context.limit}:${context.pages}`;
  }

  function tryBranchHint(context) {
    const activeBuffer = context.memory.buffer;
    if (!activeBuffer || activeBuffer.byteLength !== context.pages * MEMORY_PAGE_SIZE) return false;
    const entry = entries.get(branchHintKey(context));
    if (!entry || entry.kind !== 'branch-hint' || entry.limit !== context.limit ||
        entry.pages !== context.pages || entry.input.byteLength !== context.inputLength ||
        !equalViewToCopy(context.input, entry.input)) return false;
    pendingConsumedBytes = 0;
    pendingBranchPage = entry.requestedPage;
    touch(entry);
    ++hits;
    ++branchHintHits;
    return 5;
  }

  function insertEntry(key, kind, context, inputCopy, wasmBytes, decoded, consumed,
                       twoPageContext = null, pageCopy = null, requestedPage = null) {
    const payload = inputCopy.byteLength + wasmBytes.byteLength + (pageCopy?.byteLength ?? 0) +
      (requestedPage !== null ? 8 : 0);
    if (payload > maxPayloadBytes) return;

    removeEntry(key);
    while (entries.size >= maxEntries || payloadBytes + payload > maxPayloadBytes) {
      if (!evictOldest()) return;
    }
    const entry = {
      key,
      kind,
      input: inputCopy,
      wasm: wasmBytes,
      decoded,
      consumed,
      limit: context.limit,
      pages: context.pages,
      ...(twoPageContext ? {
        pageBase: twoPageContext.pageBase,
        pageLength: twoPageContext.pageLength,
        flags: twoPageContext.flags,
        page: pageCopy,
      } : {}),
      ...(kind === 'branch-hint' ? {requestedPage} : {}),
      payloadBytes: payload,
      ...(segmented ? {protected:false} : {}),
      prev: lruTail,
      next: null,
    };
    entries.set(key, entry);
    // Once inserted again, an absent key can only be attributed to a
    // subsequent capacity eviction. Branch hints have a separate key space.
    if (recentEvictedKeys && (kind === 'single' || kind === 'two-page')) recentEvictedKeys.delete(key);
    if (lruTail) lruTail.next = entry;
    else lruHead = entry;
    lruTail = entry;
    payloadBytes += payload;
    if (kind === 'two-page') ++twoPageEntryCount;
    if (kind === 'branch-hint') ++branchHintEntryCount;
  }

  function compileSnapshot(...args) {
    clearPending();
    const branchContext = branchHints ? requestBranchHintContext(args) : null;
    const context = requestContext(args, branchContext?.memory ?? null);
    if (branchHints) {
      if (branchContext) {
        const branchHit = tryBranchHint(branchContext);
        if (branchHit !== false) return branchHit;
        ++branchHintMisses;
      } else {
        ++branchHintBypasses;
      }
    }
    let inputCopy;
    let missReason;
    if (context) {
      const hit = tryHit(context.pc, context);
      if (typeof hit === 'number') return hit;
      missReason = hit;
      // Do this before the original import: its output region may alias input.
      inputCopy = context.input.slice();
      ++misses;
    } else {
      ++bypasses;
    }
    const branchInputCopy = branchContext ? (inputCopy ?? branchContext.input.slice()) : null;

    const status = Reflect.apply(compileSinglePage, imports, args);
    captureAfterCall(status);
    if (context && returnedLength(status) !== 5) recordJitMiss(missReason, context.pc, false);
    const branchInputStillCurrent = returnedLength(status) === 5 && branchContext && branchInputCopy &&
      branchContext.memory.buffer.byteLength === branchContext.pages * MEMORY_PAGE_SIZE &&
      equalViewToCopy(branchContext.input, branchInputCopy);
    if (branchHints && branchInputStillCurrent && returnedLength(status) === 5) {
      const requestedPage = guestPc(pendingBranchPage);
      if (requestedPage !== null && requestedPage > 0n && (requestedPage & 4095n) === 0n) {
        insertEntry(branchHintKey(branchContext), 'branch-hint', branchContext,
          branchInputCopy, new Uint8Array(0), 0, 0, null, null, requestedPage);
      }
    }
    if (!context) return status;

    const length = returnedLength(status);
    if (length === null || length < 8 || length === 5 || length > maxPayloadBytes ||
        length > context.capacity || pendingBranchPage !== 0n) return status;

    let decoded;
    let output;
    try {
      const buffer = context.memory.buffer;
      if (buffer.byteLength !== context.pages * MEMORY_PAGE_SIZE) return status;
      const data = new DataView(buffer);
      if (context.countPtr > buffer.byteLength - 4) return status;
      decoded = data.getUint32(context.countPtr, true);
      if (decoded <= 1 || decoded > context.limit || pendingConsumedBytes <= 0 ||
          pendingConsumedBytes > context.inputLength) return status;
      output = new Uint8Array(buffer, context.outputPtr, length).slice();
    } catch {
      return status;
    }
    if (inputCopy.byteLength + output.byteLength > maxPayloadBytes) return status;
    insertEntry(context.pc, 'single', context, inputCopy, output, decoded, pendingConsumedBytes);
    return status;
  }

  function compileTwoPage(...args) {
    clearPending();
    if (!twoPage) {
      const status = Reflect.apply(compileTwoPageOriginal, imports, args);
      captureAfterCall(status);
      return status;
    }

    const context = requestTwoPageContext(args);
    if (!context) {
      ++bypasses;
      ++twoPageBypasses;
      const status = Reflect.apply(compileTwoPageOriginal, imports, args);
      captureAfterCall(status);
      return status;
    }

    const key = `two-page:${context.pc.toString(16)}:${context.pageBase.toString(16)}`;
    const hit = tryHit(key, context, context);
    if (typeof hit === 'number') return hit;
    const missReason = hit;

    // Both views can overlap the output region. Snapshot before the original
    // call stages page 2 or writes the generated module.
    const inputCopy = context.input.slice();
    const pageCopy = context.page.slice();
    ++misses;
    ++twoPageMisses;
    const status = Reflect.apply(compileTwoPageOriginal, imports, args);
    captureAfterCall(status);
    if (returnedLength(status) !== 5) recordJitMiss(missReason, key, true);
    const length = returnedLength(status);
    if (length === null || length < 8 || length === 5 || length > maxPayloadBytes ||
        length > context.capacity || pendingBranchPage !== 0n) return status;

    let decoded;
    let output;
    try {
      const buffer = context.memory.buffer;
      if (buffer.byteLength !== context.pages * MEMORY_PAGE_SIZE) return status;
      const data = new DataView(buffer);
      if (context.countPtr > buffer.byteLength - 4) return status;
      decoded = data.getUint32(context.countPtr, true);
      if (decoded <= 1 || decoded > context.limit || pendingConsumedBytes <= 0 ||
          pendingConsumedBytes > context.inputLength) return status;
      output = new Uint8Array(buffer, context.outputPtr, length).slice();
    } catch {
      return status;
    }
    if (inputCopy.byteLength + pageCopy.byteLength + output.byteLength > maxPayloadBytes) return status;
    insertEntry(key, 'two-page', context, inputCopy, output, decoded, pendingConsumedBytes,
      context, pageCopy);
    return status;
  }

  const wrappedImports = {...imports, compile_snapshot: compileSnapshot};
  if (typeof compileTwoPageOriginal === 'function') wrappedImports.compile_snapshot_2page = compileTwoPage;
  if (typeof takeConsumedBytes === 'function') {
    wrappedImports.take_consumed_bytes = () => {
      const value = pendingConsumedBytes;
      pendingConsumedBytes = 0;
      return value;
    };
  }
  if (typeof getRequestedBranchPage === 'function') {
    wrappedImports.get_requested_branch_page = () => {
      const value = pendingBranchPage;
      pendingBranchPage = 0n;
      return value;
    };
  }

  const snapshot = {
    get entries() { return entries.size; },
    get bytes() { return payloadBytes; },
    get hits() { return hits; },
    get misses() { return misses; },
    get bypasses() { return bypasses; },
    get twoPageEnabled() { return twoPage; },
    get twoPageEntries() { return twoPageEntryCount; },
    get twoPageHits() { return twoPageHits; },
    get twoPageMisses() { return twoPageMisses; },
    get twoPageBypasses() { return twoPageBypasses; },
    get branchHintsEnabled() { return branchHints; },
    get branchHintEntries() { return branchHintEntryCount; },
    get branchHintHits() { return branchHintHits; },
    get branchHintMisses() { return branchHintMisses; },
    get branchHintBypasses() { return branchHintBypasses; },
    get jitMissKeyAbsent() { return jitMissKeyAbsent; },
    get jitMissInputChanged() { return jitMissInputChanged; },
    get jitMissContextChanged() { return jitMissContextChanged; },
    get jitMissTwoPageContentChanged() { return jitMissTwoPageContentChanged; },
    get jitMissOutputCapacity() { return jitMissOutputCapacity; },
    get jitMissOutputUnavailable() { return jitMissOutputUnavailable; },
    get capacityEvictions() { return capacityEvictions; },
    get evictionObservation() {
      if (!recentEvictedKeys) return null;
      // These partition jitMissKeyAbsent by presence in the bounded recent
      // eviction set. Key recurrence says nothing about byte/context reuse.
      return {
        maxRecentKeys:MAX_RECENT_EVICTED_KEYS,
        recentKeys:recentEvictedKeys.size,
        singlePage:{...evictionObservation.singlePage},
        twoPage:{...evictionObservation.twoPage},
      };
    },
    get expandedEnabled() { return expanded; },
    get maxEntries() { return maxEntries; },
    get maxPayloadBytes() { return maxPayloadBytes; },
    clear() {
      entries.clear();
      lruHead = null;
      lruTail = null;
      payloadBytes = 0;
      twoPageEntryCount = 0;
      branchHintEntryCount = 0;
      protectedHead = null;
      protectedTail = null;
      protectedEntries = 0;
      protectedBytes = 0;
      // Like the other counters, observations remain cumulative across clear.
      recentEvictedKeys?.clear();
    },
  };
  if (segmented) {
    Object.defineProperty(snapshot, 'segments', {
      enumerable:true,
      get() {
        return {
          ...segmentCounts, protectedEntries, protectedBytes,
          probationEntries:entries.size - protectedEntries,
          probationBytes:payloadBytes - protectedBytes,
          protectedEntryLimit, protectedByteLimit,
        };
      },
    });
  }
  Object.freeze(snapshot);
  return {imports: wrappedImports, snapshot};
}
