// SPDX-License-Identifier: MIT
import {sameBytes} from './same-bytes.mjs';

const CIR3_MIN_BYTES = 40;
const CIR3_MAGIC = [0x43, 0x49, 0x52, 0x33];
const TIMING_SAMPLE_LIMIT = 4096;

// CI fixture addresses. These labels identify the fixture pages, not OS PIDs.
const FORK_SOURCE_PC = 0x4000000000n;
const FORK_DEST_PC = 0x5000000000n;

function forkPageCounts() {
  return {
    requests:0, bypassed:0, attempts:0,
    lookupAttempts:0, lookupHits:0, lookupMisses:0, candidateRejected:0,
    rememberAttempts:0, stored:0, rememberRejected:0, coldDeclines:0, invalidCir:0,
    stageSucceeded:0, stageRejected:0, stageThrows:0, relocationStaged:0,
  };
}

function u32(value) {
  return typeof value === 'bigint' ? Number(value) : (Number(value) >>> 0);
}

function asU64(value) {
  return typeof value === 'bigint' ? value : BigInt(value);
}

function nowMs() {
  try {
    const value = globalThis.performance?.now?.();
    if (Number.isFinite(value)) return value;
  } catch {}
  return Date.now();
}

function addCount(record, reason) {
  record[reason] = (record[reason] ?? 0) + 1;
}


function setDecoded(memory, countPtr, count) {
  if (u32(countPtr) !== 0) new DataView(memory.buffer).setUint32(u32(countPtr), u32(count), true);
}

function copyOutput(memory, output, capacity, bytes, countPtr, decoded) {
  const cap = u32(capacity);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > cap) return 0;
  new Uint8Array(memory.buffer, u32(output), bytes.byteLength).set(bytes);
  setDecoded(memory, countPtr, decoded);
  return bytes.byteLength;
}

function isValidCir3(bytes, pc) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < CIR3_MIN_BYTES) return false;
  for (let i = 0; i < CIR3_MAGIC.length; ++i) {
    if (bytes[i] !== CIR3_MAGIC[i]) return false;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(4, true) === bytes.byteLength && view.getBigUint64(8, true) === pc;
}

function validateCirCandidate({cir, byteLength = cir?.byteLength, consumedBytes, decoded, valid = true},
                              pc, inputLength, remaining, limit, capacity, stageAvailable) {
  if (!valid || (cir && !isValidCir3(cir, pc)) || !Number.isSafeInteger(byteLength) || byteLength <= 0)
    return 'invalid_cir3';
  if (!Number.isSafeInteger(consumedBytes) || consumedBytes <= 0 ||
      consumedBytes > inputLength || consumedBytes > remaining) return 'invalid_source_length';
  if (!Number.isSafeInteger(decoded) || decoded <= 0 || decoded > limit) return 'invalid_decoded_count';
  if (byteLength > capacity) return 'cir_too_large';
  if (!stageAvailable) return 'stage_missing';
  return null;
}

function compileJit(compile, memory, pc, bytes, limit, pages,
                    countPtr, output, capacity, alreadyCompiled) {
  const compiled = alreadyCompiled ?? compile('jit', pc, bytes, limit, pages, {
    tailChaining:false,
    multiblock:false,
    hoistFastMem:false,
    inlineTlb:false,
    mem32Table32:true,
    coldTrial:false,
  });
  if (compiled.needPage !== undefined) return -1;
  if (!compiled.block) return 0;
  return copyOutput(memory, output, capacity, compiled.block, countPtr,
    compiled.telemetry?.decoded ?? 0);
}

export function createColdBridge({compiler, memory, kernelExports,
    trialEnabled = false, linkedFallback, probe = false, readOnly = false, memo, declineMemo,
    relocationMemo, shadowRelocation = false, timingEnabled =
      (typeof process !== 'undefined' && process.env?.CIR_BRIDGE_TIMING === '1')}) {
  if (!compiler || typeof compiler.compile !== 'function' ||
      typeof memory !== 'function' || typeof kernelExports !== 'function') {
    throw new TypeError('compiler, memory(), and kernelExports() are required');
  }

  // Enabled only for the CI fork fixture. Diagnostics never select a candidate.
  const forkPC = typeof process !== 'undefined' && process.env?.WAFEX_CI_FORK_PC === '1'
    ? {source:forkPageCounts(), destination:forkPageCounts(), sourceToDestinationStaged:0} : null;
  const metrics = {
    variant: trialEnabled ? 'cold' : 'single',
    timingEnabled: Boolean(timingEnabled),
    attempts: 0,
    hits: 0,
    fallbacks: 0,
    fallbackReasons: Object.create(null),
    declineKinds: Object.create(null),
    failureReasons: Object.create(null),
    compileCalls: 0,
    compileThrows: 0,
    emittedBytes: 0,
    emittedBytesByKind: {jit:0, cir:0},
    stagedBytes: 0,
    relocationHits: 0,
    relocationShadowChecks: 0,
    relocationShadowFailures: 0,
    compileTimeMs: 0,
    compileTimeMinMs: null,
    compileTimeMaxMs: null,
    compileTimeSamplesMs: [],
    compileTimeSamplesDropped: 0,
  };

  function compile(kind, ...args) {
    metrics.compileCalls++;
    const started = metrics.timingEnabled ? nowMs() : 0;
    try {
      const result = compiler.compile(...args);
      const cirBytes = result?.coldIR instanceof Uint8Array ? result.coldIR.byteLength : 0;
      const jitBytes = result?.block instanceof Uint8Array ? result.block.byteLength : 0;
      if (cirBytes) {
        metrics.emittedBytes += cirBytes;
        metrics.emittedBytesByKind.cir += cirBytes;
      }
      if (jitBytes) {
        metrics.emittedBytes += jitBytes;
        metrics.emittedBytesByKind.jit += jitBytes;
      }
      return result;
    } catch (error) {
      metrics.compileThrows++;
      addCount(metrics.failureReasons, kind + '_compile_throw');
      throw error;
    } finally {
      if (metrics.timingEnabled) {
        const elapsed = nowMs() - started;
        if (Number.isFinite(elapsed) && elapsed >= 0) {
          metrics.compileTimeMs += elapsed;
          metrics.compileTimeMinMs = metrics.compileTimeMinMs === null
            ? elapsed : Math.min(metrics.compileTimeMinMs, elapsed);
          metrics.compileTimeMaxMs = metrics.compileTimeMaxMs === null
            ? elapsed : Math.max(metrics.compileTimeMaxMs, elapsed);
          if (metrics.compileTimeSamplesMs.length < TIMING_SAMPLE_LIMIT) {
            metrics.compileTimeSamplesMs.push(Number(elapsed.toFixed(3)));
          } else {
            metrics.compileTimeSamplesDropped++;
          }
        }
      }
    }
  }

  function compileCold(pc, bytes, limit, pages) {
    return compile('cold', pc, bytes, limit, pages, {
      tailChaining:false,
      multiblock:false,
      hoistFastMem:false,
      inlineTlb:false,
      mem32Table32:true,
      collectMarkers:true,
      coldTrial:true,
      coldProbe:probe,
      coldReadOnly:readOnly,
    });
  }

  function snapshot() {
    return {
      variant: metrics.variant,
      timingEnabled: metrics.timingEnabled,
      attempts: metrics.attempts,
      hits: metrics.hits,
      fallbacks: metrics.fallbacks,
      fallbackReasons: Object.fromEntries(Object.entries(metrics.fallbackReasons).sort()),
      declineKinds: Object.fromEntries(Object.entries(metrics.declineKinds).sort()),
      failureReasons: Object.fromEntries(Object.entries(metrics.failureReasons).sort()),
      compileCalls: metrics.compileCalls,
      compileThrows: metrics.compileThrows,
      emittedBytes: metrics.emittedBytes,
      emittedBytesByKind: {...metrics.emittedBytesByKind},
      stagedBytes: metrics.stagedBytes,
      relocationHits: metrics.relocationHits,
      relocationShadowChecks: metrics.relocationShadowChecks,
      relocationShadowFailures: metrics.relocationShadowFailures,
      forkPC:forkPC ? {source:{...forkPC.source}, destination:{...forkPC.destination},
        sourceToDestinationStaged:forkPC.sourceToDestinationStaged} : null,
      compileTiming: {
        enabled: metrics.timingEnabled,
        calls: metrics.timingEnabled ? metrics.compileCalls : 0,
        elapsedMs: metrics.timingEnabled ? Number(metrics.compileTimeMs.toFixed(3)) : null,
        minMs: metrics.compileTimeMinMs === null ? null : Number(metrics.compileTimeMinMs.toFixed(3)),
        maxMs: metrics.compileTimeMaxMs === null ? null : Number(metrics.compileTimeMaxMs.toFixed(3)),
        samplesMs: metrics.timingEnabled ? metrics.compileTimeSamplesMs.slice() : [],
        samplesDropped: metrics.compileTimeSamplesDropped,
      },
    };
  }

  return {
    compileSnapshot(pcArg, ptr, length, countPtr, output, capacity, maxInstructions) {
      const linearMemory = memory();
      const linearBuffer = linearMemory?.buffer;
      const validBuffer = linearBuffer instanceof ArrayBuffer ||
        (typeof SharedArrayBuffer !== 'undefined' && linearBuffer instanceof SharedArrayBuffer);
      if (!linearMemory || !validBuffer) {
        addCount(metrics.failureReasons, 'invalid_memory');
        return 0;
      }

      const pc = asU64(pcArg);
      const fork = !forkPC ? null : pc === FORK_SOURCE_PC ? forkPC.source
        : pc === FORK_DEST_PC ? forkPC.destination : null;
      if (fork) fork.requests++;
      // Construct the bounded view immediately so invalid ptr/length pairs
      // still fail here. Direct linked fallbacks consume the original ptr and
      // length, so they do not need an owned byte snapshot.
      const inputView = new Uint8Array(linearMemory.buffer, u32(ptr), u32(length));
      const sharedInput = typeof SharedArrayBuffer !== 'undefined' &&
        inputView.buffer instanceof SharedArrayBuffer;
      const inputSnapshot = linkedFallback && !sharedInput ? null : inputView.slice();
      const remaining = 4096 - Number(pc & 4095n);
      const requestedLimit = u32(maxInstructions);
      const limit = Math.min(32, requestedLimit);
      const pages = linearMemory.buffer.byteLength / 65536;
      // Never install a provisional, unlinked block in the linked cache.
      // Replay the original request through the SDK, including two-page
      // negotiation and its original budget, when a draft is unavailable.
      const fallback = (reason, provisional) => {
        if (trialEnabled) {
          metrics.fallbacks++;
          addCount(metrics.fallbackReasons, reason ?? 'fallback');
        }
        return linkedFallback
          ? linkedFallback(pcArg, ptr, length, countPtr, output, capacity, maxInstructions)
          : compileJit(compile, linearMemory, pc, inputSnapshot ?? inputView.slice(), limit, pages,
              countPtr, output, capacity, provisional);
      };

      // The caller is the x86-64 Track B path. Exclude invalid PCs, page
      // crossing windows, and the kernel's explicitly forced one-instruction
      // retries from cold CIR attempts.
      let canAttempt = trialEnabled;
      let rejectReason;
      if (canAttempt && (pc < 0n || pc >= (1n << 47n))) rejectReason = 'pc_range';
      else if (canAttempt && inputView.byteLength === 0) rejectReason = 'empty_input';
      else if (canAttempt && inputView.byteLength > remaining) rejectReason = 'page_crossing';
      else if (canAttempt && (requestedLimit <= 1 || limit <= 1)) rejectReason = 'single_instruction';
      if (rejectReason) canAttempt = false;
      const exps = kernelExports();
      if (canAttempt) {
        if (typeof exps?.kwfex_abi10_cir_can_attempt !== 'function') {
          canAttempt = false;
          rejectReason = 'gate_missing';
        } else {
          try {
            if (Number(exps.kwfex_abi10_cir_can_attempt(pc)) === 0) {
              canAttempt = false;
              rejectReason = 'gate_rejected';
            }
          } catch (error) {
            addCount(metrics.failureReasons, 'gate_throw');
            throw error;
          }
        }
      }
      if (!canAttempt) {
        if (fork) {
          fork.bypassed++;
          console.error('fixture bypass', fork === forkPC.source ? 'parent' : 'child', rejectReason);
        }
        return fallback(rejectReason);
      }

      // The ABI10 can_attempt gate reads CPU-private sidecar state only. Take
      // the owned snapshot immediately after that read-only gate and before
      // memo/compiler work; rejected requests never consume local bytes.
      const bytes = inputSnapshot ?? inputView.slice();
      if (fork) {
        const tag = fork === forkPC.source ? 'parent' : 'child';
        const label = bytes[21] === 0x51 ? 'original' : bytes[21] === 0x62 ? 'modified' : 'other';
        console.error('fixture request', tag, label, bytes.length, limit, pages, readOnly, relocationMemo?.snapshot());
      }
      metrics.attempts++;
      if (fork) fork.attempts++;
      let cached;
      if (typeof memo?.lookupCopyInto === 'function') {
        cached = memo.lookupCopyInto(pc, bytes, limit, pages, entry => {
          const invalidReason = validateCirCandidate({
            byteLength:entry.byteLength,
            consumedBytes:entry.consumedBytes,
            decoded:entry.decoded,
            valid:entry.valid,
          }, pc, bytes.byteLength, remaining, limit, u32(capacity),
          typeof exps?.kwfex_abi10_cir_stage_draft === 'function');
          if (invalidReason) {
            entry.invalidReason = invalidReason;
            return null;
          }
          return new Uint8Array(linearMemory.buffer, u32(output), entry.byteLength);
        });
        if (cached && !cached.directCopied && !cached.invalidReason)
          cached.invalidReason = 'memo_copy_failed';
        if (cached?.invalidReason) {
          addCount(metrics.failureReasons, cached.invalidReason);
          return fallback(cached.invalidReason);
        }
      } else {
        cached = memo?.lookup(pc, bytes, limit, pages);
      }
      const relocationProfile = readOnly ? 1 : 0;
      let relocated = null;
      if (!cached && relocationMemo) {
        if (fork) fork.lookupAttempts++;
        const candidate = relocationMemo.lookup(pc, bytes, limit, pages, relocationProfile);
        if (fork) {
          if (candidate) fork.lookupHits++;
          else fork.lookupMisses++;
        }
        if (candidate) {
          const invalidReason = validateCirCandidate(candidate, pc, bytes.byteLength, remaining,
            limit, u32(capacity), typeof exps?.kwfex_abi10_cir_stage_draft === 'function');
          if (invalidReason) {
            if (fork) fork.candidateRejected++;
            addCount(metrics.failureReasons, 'relocation_' + invalidReason);
          } else relocated = candidate;
        }
      }
      // A remembered decline is only a JIT policy hint. The linked compiler
      // still receives the live page and performs its normal validation.
      if (!cached && !relocated && probe && linkedFallback && declineMemo?.lookup(pc, bytes, limit, pages))
        return fallback('remembered_decline');
      if (relocated && shadowRelocation) metrics.relocationShadowChecks++;
      const compiled = cached ? {coldIR:cached.directCopied ? null : cached.cir}
        : relocated && !shadowRelocation ? {coldIR:relocated.cir} : compileCold(pc, bytes, limit, pages);
      if (relocated && shadowRelocation) {
        const actualConsumed = Number(compiler.getLastDecodedBytes?.() ?? 0);
        const actualDecoded = Number(compiled?.telemetry?.decoded ?? 0);
        if (!(compiled?.coldIR instanceof Uint8Array) || !sameBytes(compiled.coldIR, relocated.cir) ||
            actualConsumed !== relocated.consumedBytes || actualDecoded !== relocated.decoded) {
          metrics.relocationShadowFailures++;
          throw Error('CIR relocation shadow mismatch');
        }
      }
      if (compiled.coldDeclined) {
        if (fork) fork.coldDeclines++;
        if (!probe || !linkedFallback) throw Error('unexpected cold probe decline');
        const {rejectReason, rejectOpName} = compiled;
        if (!/^[A-Za-z0-9_]{1,47}$/.test(rejectReason ?? '') ||
            typeof rejectOpName !== 'string' || !/^[A-Za-z0-9_]{0,47}$/.test(rejectOpName)) {
          throw Error('invalid trial exporter identifier');
        }
        addCount(metrics.declineKinds, rejectReason + (rejectOpName ? '/' + rejectOpName : ''));
        declineMemo?.remember(pc, bytes, limit, pages, rejectReason, rejectOpName);
        return fallback('declined');
      }
      if (compiled.needPage !== undefined) {
        addCount(metrics.failureReasons, 'need_page');
        return linkedFallback ? fallback('need_page') : -1;
      }
      if (!cached?.directCopied && !compiled.coldIR) {
        addCount(metrics.failureReasons, 'no_cold_ir');
        return fallback('no_cold_ir', compiled);
      }

      const consumedBytes = cached?.consumedBytes ?? relocated?.consumedBytes ??
        Number(compiler.getLastDecodedBytes?.() ?? 0);
      const cir = cached?.directCopied ? null : (relocated?.cir ?? compiled.coldIR);
      const decoded = cached?.decoded ?? relocated?.decoded ?? Number(compiled.telemetry?.decoded ?? 0);
      const cirLength = cached?.directCopied ? cached.byteLength : cir.byteLength;
      const invalidReason = cached?.directCopied ? null : validateCirCandidate({
        cir,
        byteLength:cirLength,
        consumedBytes,
        decoded,
      }, pc, bytes.byteLength, remaining, limit, u32(capacity),
      typeof exps?.kwfex_abi10_cir_stage_draft === 'function');
      if (invalidReason) {
        if (fork) fork.invalidCir++;
        addCount(metrics.failureReasons, invalidReason);
        return fallback(invalidReason);
      }

      // The output buffer is a short-lived staging area in the kernel's own
      // memory. StageDraft copies it synchronously before this callback returns.
      if (!cached?.directCopied)
        new Uint8Array(linearMemory.buffer, u32(output), cirLength).set(cir);
      let staged;
      try {
        staged = Number(exps.kwfex_abi10_cir_stage_draft(
          pc, consumedBytes, BigInt(u32(output)), cirLength));
      } catch (error) {
        if (fork) fork.stageThrows++;
        addCount(metrics.failureReasons, 'stage_throw');
        throw error;
      }
      if (staged === 1) {
        if (fork) fork.stageSucceeded++;
        if (memo && !cached) memo.remember(pc, bytes, limit, pages, {cir, consumedBytes, decoded});
        if (relocationMemo && !cached && !relocated) {
          const relocationMask = compiled.telemetry?.relocationMask ?? 0;
          if (relocationMask !== 0) {
            const stored = relocationMemo.remember(pc, bytes, limit, pages, relocationProfile,
              {cir, consumedBytes, decoded, relocationMask});
            if (fork) {
              fork.rememberAttempts++;
              if (stored) fork.stored++;
              else fork.rememberRejected++;
            }
          }
        }
        if (relocated) {
          metrics.relocationHits++;
          if (fork) fork.relocationStaged++;
          // Only count the exact selected source after StageDraft accepts it.
          if (forkPC && pc === FORK_DEST_PC && relocated.sourcePC === FORK_SOURCE_PC)
            forkPC.sourceToDestinationStaged++;
        }
        metrics.hits++;
        metrics.stagedBytes += cirLength;
        return -5;
      }

      // A rejected stage is not a cache hit and never returns the draft sentinel.
      if (fork) fork.stageRejected++;
      addCount(metrics.failureReasons, 'stage_rejected');
      return fallback('stage_rejected');
    },
    snapshot,
  };
}

export const CIR_EXEC_STAT_NAMES = Object.freeze([
  'recordsRegistered', 'realFexCirExports', 'fixtureCirExports', 'blocksExecuted',
  'insnsExecuted', 'promoteRequests', 'promotedEntries', 'fallbackJit',
  'invalidatedBeforeExec', 'rollbackFailed', 'evictions', 'authRejects',
  'draftStaged', 'draftPublished', 'draftDiscardedFlush', 'draftRejectedAuth',
  'draftRejectedPromote', 'registerWhileBusyViolations', 'traceCount', 'hashUsed',
]);

export function readCirExecStats(kernelExports, linearMemory) {
  const fn = kernelExports?.kwfex_abi10_cir_exec_stats;
  if (typeof fn !== 'function' || !linearMemory) return null;
  const ptr = u32(fn());
  if (!ptr || ptr + CIR_EXEC_STAT_NAMES.length * 8 > linearMemory.buffer.byteLength) return null;
  const raw = new BigUint64Array(linearMemory.buffer, ptr, CIR_EXEC_STAT_NAMES.length);
  return Object.fromEntries(CIR_EXEC_STAT_NAMES.map((name, i) => [name, Number(raw[i])]));
}
