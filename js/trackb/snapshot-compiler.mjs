// SPDX-License-Identifier: MIT
// A single compiler instance serves bounded requests. Private SDK heap only.
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'Assertion failed');
}
assert.equal = (actual, expected, msg) => {
  if (!Object.is(actual, expected)) throw new Error(msg || `Expected ${String(actual)} === ${String(expected)}`);
};
function randomFillSync(target) {
  // Web Crypto disallows views over the compiler's SharedArrayBuffer.
  const scratch = new Uint8Array(Math.min(65536, target.byteLength));
  for (let off = 0; off < target.byteLength; off += 65536) {
    const chunk = scratch.subarray(0, target.byteLength - off);
    globalThis.crypto.getRandomValues(chunk);
    target.set(chunk, off);
  }
}
import {adaptRegisterBlock, adaptMemoryBlock} from './snapshot-block.mjs';

// CI experiment only: 3 = Pre-RA + reuse, 1 = Pre-RA only, 0 = off.
const PRE_RA_CI_MODE = 3;
const PRE_RA_STAT_NAMES = Object.freeze([
  'exportHits', 'exportDeclines', 'totalRARuns', 'totalFrontendDecodes',
  'reuseStores', 'reuseHits', 'reuseRejects', 'reuseInvalidations',
]);

function configurePreRACi(exports) {
  const control = exports.WafexPreRAColdControl;
  const stats = exports.WafexPreRAColdStats;
  assert(typeof control === 'function' && control.length === 2 &&
    typeof stats === 'function' && stats.length === 1,
    'Pre-RA CI experiment requires WafexPreRAColdControl(op, val) and WafexPreRAColdStats(slot)');
  assert([0, 1, 3].includes(PRE_RA_CI_MODE), 'invalid Pre-RA CI mode');
  assert(control(0, 0n) === 0n, 'Pre-RA must default to OFF');
  const mode = BigInt(PRE_RA_CI_MODE);
  assert(control(1, mode) === mode && control(0, 0n) === mode,
    'Pre-RA mode query mismatch');
  assert(control(2, 0n) === 0n, 'Pre-RA stats reset rejected');
  // Slots 0..7 are the public experimental contract. Do not probe other slots.
  const readStats = () => {
    const result = {mode:PRE_RA_CI_MODE};
    for (let slot=0; slot<PRE_RA_STAT_NAMES.length; ++slot) {
      const value = stats(slot);
      assert(typeof value === 'bigint' && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER),
        'invalid Pre-RA stats slot ' + slot);
      result[PRE_RA_STAT_NAMES[slot]] = Number(value);
    }
    return result;
  };
  const reset = readStats();
  assert(PRE_RA_STAT_NAMES.every(name => reset[name] === 0), 'Pre-RA stats did not reset');
  return readStats;
}

// CI-only timing buckets describe actual calls to the Wasm compiler, not
// bridge attempts or memo hits. Pre-RA evidence is sampled outside the timer.
const WASM_TIMING_BUCKETS = Object.freeze([
  'preRAShortCircuit', 'preRADeclinedPostRACir', 'preRADeclinedNeedsJit', 'jit', 'unknown',
]);

function wasmTimingNow() {
  try {
    const now = globalThis.performance?.now?.() ?? Date.now();
    return Number.isFinite(now) ? now : null;
  } catch { return null; }
}

function classifyWasmTiming(coldTrial, coldProbe, status, before, after) {
  if (!coldTrial) return status === 0 ? 'jit' : 'unknown';
  if (!before || !after) return 'unknown';
  const hits = after.hits - before.hits;
  const declines = after.declines - before.declines;
  if (status === 6 && hits === 1n && declines === 0n) return 'preRAShortCircuit';
  if (status === 6 && hits === 0n && declines === 1n) return 'preRADeclinedPostRACir';
  if (coldProbe && status === 7 && hits === 0n && declines === 1n) return 'preRADeclinedNeedsJit';
  // Includes retries, traps, absent evidence and modes with Pre-RA disabled.
  return 'unknown';
}

// CI-only diagnostics. No input bytes or addresses are included in snapshots.
const PAIRING_FIELDS = Object.freeze([
  'pc', 'inputLength', 'bytes', 'limit', 'memoryPages', 'multiblock', 'tailChaining',
  'hoistFastMem', 'inlineTlb', 'mem32Table32', 'elideStraightlineBudgetCheck',
  'compat32', 'branchPage', 'coldReadOnly', 'twoPage', 'twoPageBase',
]);

function createPairingCounts() {
  return {
    coldDeclines:0, pairs:0, allEqual:0, interrupted:0, uncaptured:0, uncomparable:0,
    noLinkedCompile:0, budget:0, windowPrefix:0, content:0, budget32To64PrefixEqual:0,
    fields:Object.fromEntries(PAIRING_FIELDS.map(name => [name, {same:0, different:0}])),
  };
}

function privatePairInput(input) {
  return input.byteLength <= 4096 &&
    !(typeof SharedArrayBuffer !== 'undefined' && input.buffer instanceof SharedArrayBuffer);
}

function equalPairPrefix(a, b) {
  const length = Math.min(a.length, b.length);
  for (let i=0; i<length; ++i) if (a[i] !== b[i]) return false;
  return true;
}

function comparePairing(previous, current, coldInput, input, counts) {
  if (!privatePairInput(input)) {
    counts.uncomparable++;
    return;
  }
  counts.pairs++;
  const prefixEqual = equalPairPrefix(coldInput, input);
  const bytesEqual = coldInput.length === input.length && prefixEqual;
  let allEqual = true;
  for (const name of PAIRING_FIELDS) {
    const same = name === 'bytes' ? bytesEqual : previous[name] === current[name];
    counts.fields[name][same ? 'same' : 'different']++;
    if (!same) allEqual = false;
  }
  if (previous.limit === 32 && current.limit === 64 && prefixEqual)
    counts.budget32To64PrefixEqual++;
  if (allEqual) {
    counts.allEqual++;
    return;
  }
  // Classify differences once. Address, page and memory geometry take
  // precedence, then budget, then content or a matching shorter window.
  // Remaining option differences are reported as "other" at snapshot time.
  const differentGeometry = previous.pc !== current.pc ||
    previous.memoryPages !== current.memoryPages ||
    previous.twoPage || current.twoPage || previous.twoPageBase !== current.twoPageBase ||
    previous.inputLength > 4096 - Number(previous.pc & 4095n) ||
    current.inputLength > 4096 - Number(current.pc & 4095n);
  if (differentGeometry) return;
  if (previous.limit !== current.limit) counts.budget++;
  else if (!prefixEqual) counts.content++;
  else if (previous.inputLength !== current.inputLength) counts.windowPrefix++;
}

// Reject unknown operations before installation. Memory profiles admit
// one memory op per instruction or an isolated, ordered pair (RMW,
// memory-indirect CALL or MOVS).
const memoryIR = new Set(['LoadMem','LoadMemTSO','WasmLoadMem','WasmLoadMemTSO','StoreMem','StoreMemTSO',
  'AtomicFetchAdd','AtomicFetchSub','AtomicFetchAnd','AtomicFetchClr','AtomicFetchOr',
  'AtomicFetchXor','AtomicFetchNeg','AtomicSwap','CAS','CASPair','Push','Pop','MemSet','MemCpy',
  'WasmVLoadVectorElement']);
const scalarIR = new Set(['AndWithFlags','TestNZ','Sbfe','Sub','SubNZCV','NZCVSelect','RmifNZCV',
  'Bfi','Ashr','Lshr','Lshl','Orlshl','AddShift','Or','Mul','MulH','CondSubNZCV','LoadDF',
  'Andn','LoadNZCV','StoreNZCV','WasmMaskALU']);
const x87IR = new Set([
  'WasmX87Wait','WasmX87LoadNarrow','WasmX87BinaryStack','WasmCheckX87PendingInvalid',
  'F80Add','F80Sub','F80Mul','F80Div','F80CVT','F80CVTTo','F80CVTToInt','F80CVTInt','F80Cmp',
  'FormContextAddress','LoadContextIndexed','StoreContextIndexed','VExtractToGPR',
]);
const rmwIR = new Set(['BeginBlock','EndBlock','GuestOpcode','Constant','InlineConstant',
  'EntrypointOffset','InlineEntrypointOffset','ExitFunction','WasmLoadMemTSO','StoreMemTSO',
  'Xor','Or','InvalidateFlags','Add','Bfe','AddWithFlags','SubWithFlags','NZCVSelect','RmifNZCV','CarryInvert','StoreAF','StorePF']);
const registerIR = new Set([
  'BeginBlock', 'EndBlock', 'GuestOpcode', 'Constant', 'InlineConstant',
  'EntrypointOffset', 'InlineEntrypointOffset', 'StoreContext', 'StoreRegister',
  'LoadRegister', 'LoadContext', 'SubWithFlags', 'AddWithFlags', 'Add', 'StoreAF', 'StorePF',
  'CondJump', 'ExitFunction', 'WasmSyscall', 'Not', 'Bfe', 'Xor', 'CarryInvert'
]);

export async function compileSnapshot(module, pc, input, count, pages, {dispatch=false}={}) {
  const compiler = await createSnapshotCompiler(module, {dispatch});
  try {
    return compiler.compile(pc, input, count, pages);
  } finally {
    compiler.close();
  }
}

export async function createSnapshotCompiler(module, {dispatch=false,externalMM=false,
    memoryProvider=externalMM?'external':'none',sharedMemory=false,
    profile,externalProfile=profile??'strict',warmup=false,mem32Table32=false,
    hoistFastMem=false,elideStraightlineBudgetCheck=false,multiblock=false,inlineTlb=false,compat32=false,branchPage=false,
    collectOperations,validateBlock,onReady,compilerMem32=false,collectMarkers=true}={}) {
  assert(['external','software','none'].includes(memoryProvider));
  assert(['strict','general'].includes(externalProfile));
  assert(typeof mem32Table32 === 'boolean');
  assert(typeof hoistFastMem === 'boolean');
  assert(typeof elideStraightlineBudgetCheck === 'boolean');
  assert(typeof multiblock === 'boolean');
  assert(typeof inlineTlb === 'boolean');
  assert(typeof compat32 === 'boolean');
  assert(typeof branchPage === 'boolean');
  assert(!(elideStraightlineBudgetCheck && multiblock),
    'elideStraightlineBudgetCheck (0x0800) and multiblock (0x1000) cannot be combined');
  const hasMemory=memoryProvider!=='none';
  const generalExternal=externalProfile==='general';
  const trackOperations=collectOperations ?? !generalExternal;
  assert(typeof collectMarkers === 'boolean');
  assert(collectMarkers || (generalExternal && !trackOperations),
    'collectMarkers:false requires untracked external-general mode');
  const captureMarkers=collectMarkers;
  const checkBlockValid=validateBlock ?? !generalExternal;
  assert(typeof trackOperations === 'boolean');
  assert(typeof checkBlockValid === 'boolean');
  assert(!generalExternal || memoryProvider==='external', 'general externalProfile requires external memoryProvider');
  assert(!hasMemory || dispatch);
  // Read once at construction; ordinary runs do no pairing or byte copies.
  const pairingEnabled = typeof process !== 'undefined' && process.env?.WAFEX_CI_COLD_PAIRING === '1';
  const pairingCounts = pairingEnabled ? createPairingCounts() : null;
  let pairingPending = null, pairingPageBase = null;
  let pairingFallbackActive = false, pairingInput = null;
  let markers, markerCountTotal=0, markerCallbacks=0, markerBatchExpected=false, markerBatchReceived=false,
    accessPositions, rmw, previousAccess;
  let pc, input, count, pages, wantTailChain=false, wantMem32=mem32Table32, wantHoistFastMem=hoistFastMem,
    wantElideBudget=elideStraightlineBudgetCheck, wantMultiblock=multiblock, wantInlineTlb=inlineTlb, wantCompat32=compat32, wantBranchPage=branchPage, busy=false, closed=false, requests=0;
  const operations = new Set();
  assert(typeof compilerMem32 === 'boolean');
  const memory = compilerMem32
    ? new WebAssembly.Memory({shared:true, initial:512, maximum:4096})
    : new WebAssembly.Memory({address:'i64', shared:true, initial:512n, maximum:262144n});
  const _cptr = (n) => compilerMem32 ? Number(n) : BigInt(n);
  const view = () => new DataView(memory.buffer);
  const bytes = (p,n) => new Uint8Array(memory.buffer,Number(p),Number(n));
  const put = (p,v) => view().setBigUint64(p,BigInt(v),true);
  let thread = 0n, result, received = false, coldDecline;
  const mappings = new Map();
  const decoder = new TextDecoder();
  function diagnostic(data) {
    if (typeof process !== 'undefined' && process.stderr?.write) {
      process.stderr.write(data.slice());
    } else {
      console.error(decoder.decode(data.slice()));
    }
  }
  function syscall(number,...args) {
    const [a,b,c,d,e] = args.map(Number);
    switch (Number(number)) {
      case 113: {
        assert.equal(a,1); // CLOCK_MONOTONIC
        const ns=BigInt(Math.floor(performance.now()*1e6));
        put(b,ns/1000000000n);
        put(b+8,ns%1000000000n);
        return 0n;
      }
      case 66: {
        assert(a===1 || a===2);
        let total=0;
        for(let i=0;i<c;i++){
          const p=view().getBigUint64(b+16*i,true);
          const n=view().getBigUint64(b+16*i+8,true);
          diagnostic(bytes(p,n));
          total+=Number(n);
        }
        return BigInt(total);
      }
      case 245: { // wasm_get_args: one argv entry, empty environment, auxv.
        assert(b >= 256);
        const text = new TextEncoder().encode('wafex-compiler\0');
        view().setUint32(a,256,true);
        view().setUint32(a+8,1,true);
        put(a+16,a+32); put(a+24,a+48); put(a+32,a+224);
        [6,65536,25,a+192,0,0].forEach((v,i) => put(a+56+8*i,v));
        randomFillSync(bytes(a+192,16));
        bytes(a+224,text.length).set(text);
        return 0n;
      }
      case 244: thread=args[0]; return 0n;
      case 278: randomFillSync(bytes(a,b)); return BigInt(b);
      case 172: case 96: case 178: return 1n;
      case 222: { // Fresh anonymous mappings only. Release entire heap at exit.
        assert(!a && b>0 && c===3 && d===34 && e===-1);
        // musl can grow the same heap independently. Always allocate at the
        // current end, never at a stale __heap_end from instantiation.
        const p=_cptr(Number(memory.grow(compilerMem32?Math.ceil(b/65536):BigInt(Math.ceil(b/65536))))*65536);
        mappings.set(p,b);
        return p;
      }
      case 215: {
        assert.equal(mappings.get(args[0]),b);
        mappings.delete(args[0]); // no reuse before instance disposal
        return 0n;
      }
      case 64: {
        assert(a===1 || a===2);
        diagnostic(bytes(b,c));
        return BigInt(c);
      }
      // Optional compiler probes (access, affinity, prctl, mprotect, madvise).
      case 48: case 123: case 167: case 226: case 233: return -38n;
      default: throw Error('unexpected compiler syscall '+number);
    }
  }
  const imports = {env:{memory},linux:{syscall,get_thread_area:()=>thread},
    linux_user_poll:{poll_needed:()=>0},pilot:{
      marker(offset,isolated) {
        markerCallbacks++;
        if (markerBatchExpected) {
          assert(!markerBatchReceived && Number.isInteger(offset) && offset>0 && offset<=256 &&
            (isolated===0 || isolated===1), 'invalid aggregate marker callback');
          markerCountTotal+=offset;
          if (isolated) rmw=true;
          markerBatchReceived=true;
          return;
        }
        if (isolated) rmw=true;
        markerCountTotal++;
        if (captureMarkers) markers.push(offset);
      },
      operation(ptr,len) {
        if (!trackOperations) return;
        const name = decoder.decode(bytes(ptr,len).slice());
        if (hasMemory && memoryIR.has(name)) {
          const position=markers.length-1;
          if (!generalExternal) {
            if (rmw) {
              assert.equal(position,0);
              assert.equal(name,['WasmLoadMemTSO','StoreMemTSO'][accessPositions.length]);
            } else if (accessPositions.at(-1)===position) {
              assert(position===0 && accessPositions.length===1 &&
                ((previousAccess==='WasmLoadMemTSO' && name==='Push') ||
                 (previousAccess==='WasmLoadMem' && name==='StoreMem') ||
                 (previousAccess==='WasmLoadMem' && name==='WasmVLoadVectorElement') ||
                 (previousAccess==='StoreMem' && name==='StoreMem')), 'unsupported access pair');
            } else {
              assert(position>=0,'missing instruction marker');
            }
          }
          previousAccess=name;
          accessPositions.push(position);
        }
        operations.add(name);
      },
      request(ptr) {
        assert(!received);
        received = true;
        const a = Number(ptr);
        put(a,pc);
        const mode = (hasMemory?2:+dispatch) | (wantTailChain?0x100:0) | (wantMem32?0x200:0) |
          (wantHoistFastMem?0x400:0) | (wantElideBudget?0x800:0) | (wantMultiblock?0x1000:0) | (wantInlineTlb?0x2000:0) | (wantCompat32?0x4000:0) |
          (!trackOperations?0x8000:0) | (wantBranchPage?0x01000000:0);
        [count,pages,input.length,mode].forEach((v,i)=>view().setUint32(a+8+4*i,v,true));
        bytes(a+24,input.length).set(input);
      },
      result(ptr,len,decoded,blocks,ops,reads) {
        assert(received && !result);
        result = {block:bytes(ptr,len).slice(),telemetry:{decoded,blocks,ops,reads,postRA:true}};
      },
      decline(reasonPtr,reasonLen,opPtr,opLen) {
        assert(coldDecline === undefined, 'cold decline may be reported only once');
        function readIdentifier(ptr,len,required) {
          const n=Number(len);
          if (!Number.isSafeInteger(n) || n<0 || n>47) return required?'other':'';
          const raw=bytes(Number(ptr),n);
          let value='';
          for (const c of raw) {
            if (!((c>=0x30 && c<=0x39) || (c>=0x41 && c<=0x5a) ||
                  (c>=0x61 && c<=0x7a) || c===0x5f)) return required?'other':'';
            value+=String.fromCharCode(c);
          }
          return value || (required?'unknown':'');
        }
        coldDecline={rejectReason:readIdentifier(reasonPtr,reasonLen,true),
          rejectOpName:readIdentifier(opPtr,opLen,false)};
      }
    }};
  for (const {module:ns,name,kind} of WebAssembly.Module.imports(module)) {
    if (kind==='function') (imports[ns]??={})[name]??=()=>{throw Error('unexpected import '+ns+'.'+name)};
  }
  const {exports: e}=await WebAssembly.instantiate(module,imports);
  // Match musl's wasm crt_arch startup but leave main/exit to the one-shot
  // executable. The reactor remains alive until close().
  const args=view().getBigUint64(Number(e.__wasm_process_args.value),true);
  syscall(245,_cptr(args),_cptr(262144));
  e.__init_libc(view().getBigUint64(Number(args)+24,true),view().getBigUint64(Number(args)+32,true));
  e.__libc_start_init();
  e.__wasm_call_ctors();
  const readPreRAColdStats = configurePreRACi(e);
  // Opt-in CI instrumentation only. No additional Stats calls when disabled.
  const wasmTimingEnabled = typeof process !== 'undefined' &&
    process.env?.WAFEX_CI_WASM_COMPILE_TIMING === '1';
  const emptyTiming = () => ({calls:0, timedCalls:0, elapsedMs:0});
  const wasmTiming = wasmTimingEnabled ? Object.fromEntries(
    WASM_TIMING_BUCKETS.map(name => [name, emptyTiming()])) : null;
  if (wasmTiming) {
    // Independent partitions of jit, not additional top-level time buckets.
    wasmTiming.jit.byFrontendReuse = {
      consumed:emptyTiming(), notConsumed:emptyTiming(), unknown:emptyTiming(),
    };
    wasmTiming.jit.byLinkConfig = {
      linked:emptyTiming(), unlinked:emptyTiming(), other:emptyTiming(),
    };
  }
  function readWasmPreRAEvidence() {
    try {
      // Slots 0 and 1 are the existing export-hit and export-decline counters.
      const hits = e.WafexPreRAColdStats(0), declines = e.WafexPreRAColdStats(1);
      return typeof hits === 'bigint' && typeof declines === 'bigint' &&
        hits >= 0n && declines >= 0n ? {hits, declines} : null;
    } catch { return null; }
  }
  function readWasmReuseEvidence() {
    try {
      // Existing PreRA stats: RA runs, frontend decodes, successful restores.
      // A restore alone is insufficient: its later binding can still fail.
      const ra = e.WafexPreRAColdStats(2), decodes = e.WafexPreRAColdStats(3),
        hits = e.WafexPreRAColdStats(5);
      return [ra, decodes, hits].every(v => typeof v === 'bigint' && v >= 0n)
        ? {ra, decodes, hits} : null;
    } catch { return null; }
  }
  function classifyWasmReuse(status, before, after) {
    if (status !== 0 || !before || !after) return 'unknown';
    const ra = after.ra - before.ra, decodes = after.decodes - before.decodes,
      hits = after.hits - before.hits;
    // Consuming the restored IR skips both frontend decoding and RA.
    if (hits === 1n && decodes === 0n && ra === 0n) return 'consumed';
    if (hits === 0n && decodes > 0n && ra > 0n) return 'notConsumed';
    return 'unknown';
  }
  function addTiming(bucket, started, ended) {
    bucket.calls++;
    if (started !== null && ended !== null && ended >= started) {
      bucket.timedCalls++;
      bucket.elapsedMs += ended - started;
    }
  }
  function timedWasmCompile(coldTrial, coldProbe, coldReadOnly, markerBatchExpected,
                            multiblock, tailChaining) {
    const before = coldTrial ? readWasmPreRAEvidence() : readWasmReuseEvidence();
    let status;
    const started = wasmTimingNow();
    try {
      status = coldTrial ? (coldProbe ? (coldReadOnly ? e.WafexProbeReadOnlyColdSnapshot() : e.WafexProbeColdSnapshot()) : e.WafexTryColdSnapshot()) : markerBatchExpected
        ? e.WafexCompileSnapshot(0x4d430001)
        : e.WafexCompileSnapshot();
      return status;
    } finally {
      // Stop timing before the diagnostic Wasm calls. Do not query a
      // potentially trapped instance after an exception.
      const ended = wasmTimingNow();
      const after = status === undefined ? null :
        coldTrial ? readWasmPreRAEvidence() : readWasmReuseEvidence();
      const name = classifyWasmTiming(coldTrial, coldProbe, status, before, after);
      const bucket = wasmTiming[name];
      addTiming(bucket, started, ended);
      if (name === 'jit') {
        const reuse = classifyWasmReuse(status, before, after);
        // This describes requested options, not evidence that a link was emitted.
        const link = multiblock && tailChaining ? 'linked' :
          !multiblock && !tailChaining ? 'unlinked' : 'other';
        addTiming(bucket.byFrontendReuse[reuse], started, ended);
        addTiming(bucket.byLinkConfig[link], started, ended);
      }
    }
  }
  onReady?.(e,memory);
  const markerBatchProtocol=typeof e.WafexCompileSnapshot==='function' &&
    e.WafexCompileSnapshot.length===1;
  const api = {
    compile(address, snapshot, limit, memoryPages, {tailChaining=false, coldTrial=false, coldProbe=false, coldReadOnly=false, mem32Table32: callMem32=mem32Table32,
      hoistFastMem: callHoist=hoistFastMem, elideStraightlineBudgetCheck: callElideBudget=elideStraightlineBudgetCheck,
      multiblock: callMultiblock=multiblock, inlineTlb: callInlineTlb=inlineTlb, compat32: callCompat32=compat32, branchPage: callBranchPage=branchPage}={}) {
      // A decline may pair only inside the bridge's synchronous linked fallback.
      let previousPair = pairingEnabled ? pairingPending : null;
      if (pairingEnabled) pairingPending = null;
      assert(!closed && !busy);
      assert(typeof coldProbe === 'boolean');
      assert(typeof coldReadOnly === 'boolean');
      assert(!coldProbe || coldTrial === true, 'coldProbe requires coldTrial:true');
      assert(!coldReadOnly || coldProbe === true, 'coldReadOnly requires coldProbe:true');
      if (coldTrial) {
        assert(typeof e.WafexTryColdSnapshot==='function' && dispatch &&
          memoryProvider==='external' && generalExternal && captureMarkers &&
          !callCompat32 && !tailChaining && !callMultiblock && !callBranchPage,
          'cold trial requires an experimental compiler and immutable single-page x86-64 fixture');
        assert(!coldProbe || typeof e.WafexProbeColdSnapshot==='function',
          'coldProbe requires an experimental compiler with WafexProbeColdSnapshot');
        assert(!coldReadOnly || typeof e.WafexProbeReadOnlyColdSnapshot==='function',
          'coldReadOnly requires an experimental compiler with WafexProbeReadOnlyColdSnapshot');
      }
      assert(typeof tailChaining === 'boolean');
      assert(typeof callMem32 === 'boolean');
      assert(typeof callHoist === 'boolean');
      assert(typeof callElideBudget === 'boolean');
      assert(typeof callMultiblock === 'boolean');
      assert(typeof callInlineTlb === 'boolean');
      assert(typeof callCompat32 === 'boolean');
      assert(typeof callBranchPage === 'boolean');
      assert(!callBranchPage || (callMultiblock && hasMemory && typeof e.WafexBranchPageControl === 'function'),
        'branchPage (0x01000000) requires multiblock, external memoryProvider, and v1.9.40+ compiler');
      assert(!callInlineTlb || callHoist, 'inlineTlb (0x2000) requires hoistFastMem (0x0400)');
      assert(!(callElideBudget && callMultiblock),
        'elideStraightlineBudgetCheck (0x0800) and multiblock (0x1000) cannot be combined');
      assert(!callElideBudget || (hasMemory && !callMultiblock),
        'elideStraightlineBudgetCheck (0x0800) requires external memoryProvider');
      assert(!callMultiblock || (dispatch && hasMemory),
        'multiblock (0x1000) requires dispatch and external memoryProvider');
      assert(!tailChaining || (generalExternal && hasMemory),
        'tailChaining requires general externalProfile and external memoryProvider');
      assert(typeof address === 'bigint' && address >= 0n && address < (1n<<47n));
      const remaining=4096-Number(address&4095n);
      assert(snapshot instanceof Uint8Array && snapshot.length &&
        (snapshot.length<=remaining || (dispatch && limit===1 && snapshot.length<=15)));
      assert(Number.isSafeInteger(limit) && limit > 0 && limit <= 256);
      assert(Number.isSafeInteger(memoryPages) && memoryPages > 0 && memoryPages <= 262144);
      let pairingCurrent = null;
      if (pairingEnabled && (previousPair || (coldTrial && coldProbe))) {
        pairingCurrent = {
          pc:address, inputLength:snapshot.byteLength, limit, memoryPages,
          multiblock:callMultiblock, tailChaining, hoistFastMem:callHoist, inlineTlb:callInlineTlb,
          mem32Table32:callMem32, elideStraightlineBudgetCheck:callElideBudget, compat32:callCompat32,
          branchPage:callBranchPage, coldReadOnly, twoPage:pairingPageBase !== null,
          twoPageBase:pairingPageBase,
        };
        if (previousPair) {
          if (coldTrial || !pairingFallbackActive || !pairingInput) pairingCounts.interrupted++;
          else comparePairing(previousPair, pairingCurrent, pairingInput, snapshot, pairingCounts);
          previousPair = null; // Release the old copy before a new decline can be retained.
        }
      }
      pc=address; input=snapshot; count=limit; pages=memoryPages; wantTailChain=tailChaining;
      wantMem32=callMem32; wantHoistFastMem=callHoist; wantElideBudget=callElideBudget; wantMultiblock=callMultiblock; wantInlineTlb=callInlineTlb; wantCompat32=callCompat32; wantBranchPage=callBranchPage;
      operations.clear();
      markers=captureMarkers?[]:undefined;
      markerCountTotal=0;
      markerCallbacks=0;
      markerBatchExpected=!captureMarkers && markerBatchProtocol;
      markerBatchReceived=false;
      accessPositions=[];
      previousAccess=undefined;
      rmw=false;
      if (hasMemory) assert(limit <= (wantMultiblock ? 64 : 32));
      received=false;
      coldDecline=undefined;
      busy=true;
      let inWasm = true;
      try {
        const status=wasmTiming ? timedWasmCompile(coldTrial, coldProbe, coldReadOnly,
          markerBatchExpected, callMultiblock, tailChaining)
          : coldTrial ? (coldProbe ? (coldReadOnly ? e.WafexProbeReadOnlyColdSnapshot() : e.WafexProbeColdSnapshot()) : e.WafexTryColdSnapshot()) : markerBatchExpected
          ? e.WafexCompileSnapshot(0x4d430001)
          : e.WafexCompileSnapshot();
        // The compiler consumes staged page 2 on a completed request.
        if (pairingEnabled) pairingPageBase = null;
        if (status===0 || status===4 || (coldTrial && status===6) || (coldProbe && status===7)) inWasm = false;
        if (status===0 && markerBatchExpected)
          assert(markerBatchReceived && markerCallbacks===1,
            'compact marker protocol did not return exactly one summary callback');
        if (status===4) {
          assert(dispatch && remaining<15 && input.length===remaining && !result && !operations.size);
          return {needPage:address+BigInt(remaining)};
        }
        if (status===5) {
          assert(wantBranchPage && typeof e.WafexBranchPageControl === 'function' && !result);
          return {needBranchPage:e.WafexBranchPageControl(0,0n,0)};
        }
        if (coldProbe && status===7) {
          assert(!result, 'declined cold probe unexpectedly returned a Wasm module');
          if (pairingEnabled) {
            pairingCounts.coldDeclines++;
            if (pairingCurrent && privatePairInput(snapshot)) {
              // Keep metadata only. The bridge supplies its existing private
              // input for the duration of the synchronous fallback.
              pairingPending = pairingCurrent;
            } else {
              pairingCounts.uncaptured++;
            }
          }
          return {coldDeclined:true,
            rejectReason:coldDecline?.rejectReason ?? 'unknown',
            rejectOpName:coldDecline?.rejectOpName ?? ''};
        }
        if (coldTrial && status===6) {
          assert(result && result.telemetry.reads>0 && result.telemetry.ops>0 &&
            markerCountTotal===result.telemetry.decoded && markerCountTotal>0 &&
            markerCountTotal<=count && result.block.length >= 4 && new DataView(result.block.buffer, result.block.byteOffset).getUint32(0) === 0x43495233);
          return {coldIR:result.block,telemetry:{...result.telemetry,markers,
            compilerLinearBytes:memory.buffer.byteLength,request:++requests}};
        }
        assert.equal(status,0);
        assert(result && result.telemetry.reads>0);
        result.telemetry.compilerLinearBytes=memory.buffer.byteLength;
        result.telemetry.request=++requests;
        if (dispatch) {
          // A conditional can add several IR exit blocks for one basic block.
          assert(result.telemetry.decoded > 0 && result.telemetry.decoded <= count && (!trackOperations || operations.size));
          if (trackOperations) {
            result.telemetry.operations=Array.from(operations);
          }
          if (hasMemory) {
            if (!wantBranchPage) assert.equal(markerCountTotal,result.telemetry.decoded);
            if (!generalExternal && (accessPositions[1]===0 || operations.has('MemSet') || operations.has('MemCpy') ||
                operations.has('Break') || operations.has('Div') || operations.has('UDiv') ||
                operations.has('WasmCheckAlignment') || operations.has('WasmX87Wait') ||
                operations.has('WasmCheckX87PendingInvalid')))
              assert.equal(markers.length,1);
            result.telemetry.accesses=accessPositions.length;
            if (captureMarkers) result.telemetry.markers=markers;
            else {
              result.telemetry.markerCount=markerCountTotal;
              result.telemetry.markerCallbacks=markerCallbacks;
              result.telemetry.markerProtocol=markerBatchExpected?'aggregate':'per-marker';
            }
            result.telemetry.accessPositions=accessPositions;
          }
          if (rmw) {
            assert(hasMemory && markerCountTotal===1 && (!trackOperations || accessPositions.length===2));
            if (!generalExternal) {
              assert(operations.has('AddWithFlags') || operations.has('SubWithFlags'));
              for (const name of operations) assert(rmwIR.has(name),'unsupported RMW IR: '+name);
            }
            result.telemetry.rmw=true;
          } else if (!generalExternal) {
            for (const name of operations)
              assert(registerIR.has(name) || (hasMemory && (memoryIR.has(name) || scalarIR.has(name) || x87IR.has(name) ||
                name==='VCastFromGPR' || name==='VZip' || name==='LoadNamedVectorConstant' ||
                name==='WasmCheckAlignment' || name==='Break' || name==='Div' || name==='UDiv' ||
                name==='WasmExtendALU' || name==='Select' || name==='VAdd' ||
                name==='WasmVExtractToGPR' || name==='And' || name==='InvalidateFlags' ||
                name==='WasmCheckMXCSR' || name==='SetRoundingMode')), 'unsupported dispatch IR: '+name);
          } else if (checkBlockValid) {
            assert(WebAssembly.validate(result.block),'invalid emitted wasm block');
          }
        } else {
          assert.equal(result.telemetry.decoded,count);
          assert.equal(result.telemetry.blocks,1);
        }
        const block=hasMemory ? adaptMemoryBlock(result.block,pages,sharedMemory,{general:generalExternal,tailChaining:wantTailChain,mem32Table32:wantMem32})
                           : adaptRegisterBlock(result.block,pages);
        return {block,telemetry:result.telemetry};
      } catch (err) {
        if (inWasm || err instanceof WebAssembly.RuntimeError) {
          closed=true; // A trapped or aborted compiler must not be reused.
        }
        throw err;
      } finally {
        busy=false;
        wantTailChain=false;
        wantBranchPage=false;
        input=result=undefined;
        markerBatchExpected=false;
        markerBatchReceived=false;
        coldDecline=undefined;
      }
    },
    getPreRAColdStats() {
      return readPreRAColdStats();
    },
    ...(wasmTiming ? {
      getWasmCompileTiming() {
        const snapshot = Object.fromEntries(WASM_TIMING_BUCKETS.map(name => [name, {...wasmTiming[name]}]));
        for (const partition of ['byFrontendReuse', 'byLinkConfig']) {
          snapshot.jit[partition] = Object.fromEntries(Object.entries(wasmTiming.jit[partition])
            .map(([name, bucket]) => [name, {...bucket}]));
        }
        return snapshot;
      },
    } : {}),
    ...(pairingEnabled ? {
      // The bridge owns this input and clears it in finally before returning
      // to the guest. No input copy is retained between calls.
      beginColdPairFallback(bytes) {
        if (!pairingPending) return false;
        if (!(bytes instanceof Uint8Array) || !privatePairInput(bytes) ||
            bytes.byteLength !== pairingPending.inputLength) {
          pairingPending = null;
          pairingCounts.uncaptured++;
          return false;
        }
        pairingFallbackActive = true;
        pairingInput = bytes;
        return true;
      },
      endColdPairFallback() {
        if (pairingPending) {
          // The linked memo may have served the request without compiling.
          pairingCounts.noLinkedCompile++;
          pairingPending = null;
        }
        pairingInput = null;
        pairingFallbackActive = false;
      },
    } : {}),
    getColdPairingStats() {
      if (!pairingEnabled) return null;
      const {pairs, allEqual, budget, windowPrefix, content} = pairingCounts;
      return {
        coldDeclines:pairingCounts.coldDeclines, pairs, allEqual,
        interrupted:pairingCounts.interrupted, noLinkedCompile:pairingCounts.noLinkedCompile,
        uncaptured:pairingCounts.uncaptured, uncomparable:pairingCounts.uncomparable,
        pending:pairingPending === null ? 0 : 1,
        causes:{budget, windowPrefix, content, other:pairs - allEqual - budget - windowPrefix - content,
          budget32To64PrefixEqual:pairingCounts.budget32To64PrefixEqual},
        // fields.bytes.same already counts equal-length, fully equal bytes.
        fields:Object.fromEntries(PAIRING_FIELDS.map(name => [name, {...pairingCounts.fields[name]}])),
      };
    },
    close() {
      assert(!busy);
      if (!closed) {
        closed=true;
        if (pairingEnabled) {
          pairingPending = null;
          pairingPageBase = null;
          pairingInput = null;
          pairingFallbackActive = false;
        }
        e.WafexCloseCompiler();
      }
    },
    getLastDecodedBytes() {
      if (closed || typeof e.WafexGetLastDecodedBytes !== 'function') return 0;
      return e.WafexGetLastDecodedBytes() >>> 0;
    },
    stageBranchPage(pageBase, pageBytes) {
      assert(!closed && !busy && typeof e.WafexBranchPageControl === 'function');
      assert(typeof pageBase === 'bigint' && (pageBase & 4095n) === 0n && pageBase < (1n<<47n));
      assert(pageBytes instanceof Uint8Array && pageBytes.length > 0 && pageBytes.length <= 4096);
      const ptr = Number(e.WafexBranchPageControl(1, pageBase, pageBytes.length));
      assert(ptr > 0, 'WafexBranchPageControl(stage) rejected page2');
      bytes(ptr, pageBytes.length).set(pageBytes);
      if (pairingEnabled) pairingPageBase = pageBase;
    },
    getUsedBranchPage() {
      if (closed || typeof e.WafexBranchPageControl !== 'function') return 0n;
      return e.WafexBranchPageControl(2, 0n, 0);
    },
    getBranchPageSpan() {
      if (closed || typeof e.WafexBranchPageControl !== 'function') return {minOffset:0,length:0};
      const packed = e.WafexBranchPageControl(3, 0n, 0);
      return {minOffset:Number(packed>>32n),length:Number(packed&0xffffffffn)};
    },
    clearBranchPage() {
      if (!closed && typeof e.WafexBranchPageControl === 'function') e.WafexBranchPageControl(4, 0n, 0);
      if (pairingEnabled) pairingPageBase = null;
    }
  };
  if (warmup) {
    // Opt-in one-time warmup to move lazy decoder/RA init and Liftoff
    // compilation off the first guest block compile.
    api.compile(0x400000n, new Uint8Array([0x90]), 1, 1);
  }
  return api;
}

export function createSnapshotImports(compiler, getMemory, {traceBranches=true}={}) {
  // The memory32 artifact retains i64 pointer parameters in its host ABI.
  const offset = value => typeof value === 'bigint' ? Number(value) : value >>> 0;
  const branchFlag = 0x01000000;
  const options = {
    multiblock: true, hoistFastMem: true, inlineTlb: false,
    tailChaining: true, mem32Table32: true,
  };
  let requested = 0n;
  function compile(mem, pc, ptr, length, countPtr, output, capacity, limit, branchPage) {
    const bytes = new Uint8Array(mem.buffer, offset(ptr), offset(length)).slice();
    const result = compiler.compile(pc, bytes, Math.min(64, offset(limit)),
      mem.buffer.byteLength / 65536, {...options, branchPage});
    if (result.needPage !== undefined) return -1;
    if (result.needBranchPage !== undefined) {
      requested = result.needBranchPage;
      return 5;
    }
    if (result.block.length > offset(capacity)) return 0;
    new Uint8Array(mem.buffer, offset(output), result.block.length).set(result.block);
    new DataView(mem.buffer).setUint32(offset(countPtr), result.telemetry.decoded, true);
    return result.block.length;
  }
  return {
    take_consumed_bytes: () => compiler.getLastDecodedBytes(),
    get_requested_branch_page() {
      const page = requested;
      requested = 0n;
      return page;
    },
    compile_snapshot(pc, ptr, length, countPtr, output, capacity, limit) {
      requested = 0n;
      const mem = getMemory();
      if (!mem) return 0;
      return compile(mem, pc, ptr, length, countPtr, output, capacity, limit, traceBranches && limit > 1);
    },
    compile_snapshot_2page(pc, ptr, length, pageBase, pagePtr, pageLen, countPtr, output, capacity, limit, flags) {
      requested = 0n;
      const mem = getMemory();
      if (!mem) return 0;
      const stage = (Number(flags) & branchFlag) !== 0;
      if (!stage) {
        // The dispatcher declined page 2. Do not recursively request it again.
        return compile(mem, pc, ptr, length, countPtr, output, capacity, limit, false);
      }
      if (Number(pageLen) !== 4096 || pageBase <= 0n || pageBase >= (1n<<47n) || (pageBase & 4095n)) return 0;
      try {
        // The staging buffer can overlap the output region.
        compiler.stageBranchPage(pageBase, new Uint8Array(mem.buffer, offset(pagePtr), Number(pageLen)).slice());
        return compile(mem, pc, ptr, length, countPtr, output, capacity, limit, true);
      } finally {
        compiler.clearBranchPage();
      }
    },
  };
}
