// SPDX-License-Identifier: MIT
// Per-VM execution policy. The kernel remains responsible for execute permission,
// publication under the current mapping, and promotion of hot blocks.
import {createColdBridge, readCirExecStats} from './cir-bridge.mjs';
import {createCirMemo} from './cir-memo.mjs';
import {createLinkedPCShadow} from './linked-pc-shadow.mjs';
import {createLinkedPCReplay} from './linked-pc-replay.mjs';
import {createLinkedMemo} from './linked-memo.mjs';

export function checkRuntime(kernel, compiler, mode) {
  if (!['jit','memo','hybrid'].includes(mode)) throw Error('Unknown wafex execution mode');
  if (mode !== 'hybrid') return;
  for (const [module, names] of [
    [kernel, ['set_enabled','rebind_set_enabled','stage_draft','can_attempt','exec_stats']
      .map(n => 'kwfex_abi10_cir_' + n)],
    [compiler, ['WafexTryColdSnapshot','WafexProbeColdSnapshot']],
  ]) {
    const functions = new Set(WebAssembly.Module.exports(module)
      .filter(e => e.kind === 'function').map(e => e.name));
    for (const name of names) if (!functions.has(name)) throw Error('Missing cold IR export: '+name);
  }
}

export function createExecution(mode, compiler, createImports, memory, kernelExports, {linkedPC} = {}) {
  if (linkedPC !== undefined && linkedPC !== 'shadow' && linkedPC !== 'replay')
    throw Error('Unknown linked PC policy');
  let calls = 0;
  const shadow = linkedPC === 'shadow' ? createLinkedPCShadow() : null;
  const replay = linkedPC === 'replay' ? createLinkedPCReplay() : null;
  const observed = Object.create(compiler, {
    linkedPCPolicy: {value:shadow},
    linkedPCReplay: {value:replay},
    compile: {value: (...args) => { ++calls; return compiler.compile(...args); }},
  });
  const imports = createImports(observed, memory);
  const hybrid = mode === 'hybrid';
  const linked = mode === 'jit' ? null : createLinkedMemo(imports, memory, {
    twoPage:true, shortBlocks:true, branchHints:hybrid, expanded:hybrid,
  });
  const backend = linked?.imports ?? imports;
  const memo = hybrid ? createCirMemo({expanded:true,segmented:true}) : null;
  const bridge = hybrid && createColdBridge({
    compiler, memory, kernelExports, memo, trialEnabled:true, probe:true,
    timingEnabled:false, linkedFallback:backend.compile_snapshot,
  });
  let configured = false;
  return {
    imports: {
      ...backend,
      mode0_enabled() {
        // Authorization policy must be selected before the first JIT window.
        if (hybrid && kernelExports().kwfex_abi10_cir_rebind_set_enabled(1) !== 1)
          throw Error('Cold IR execution-page revalidation unavailable');
        return 1;
      },
      ...(hybrid ? {compile_snapshot(...args) {
        if (!configured) {
          if (kernelExports().kwfex_abi10_cir_set_enabled(1,128) !== 1)
            throw Error('Cold IR configuration failed');
          configured = true;
        }
        return bridge.compileSnapshot(...args);
      }} : {}),
    },
    release() {
      shadow?.clear();
      replay?.clear();
      memo?.clear();
      linked?.snapshot.clear();
    },
    snapshot() {
      // Diagnostic records can outlive the VM. Keep mutable cache methods
      // and the closures they capture out of those records.
      const {clear: unused, ...linkCounters} = linked?.snapshot ?? {};
      return {mode, calls, pcShadow:shadow?.snapshot() ?? null, pcReplay:replay?.snapshot() ?? null, stats:readCirExecStats(kernelExports(), memory()),
        linked:linked ? linkCounters : null,
        cold:hybrid ? bridge.snapshot() : null,
        coldMemo:memo?.snapshot() ?? null};
    },
  };
}
