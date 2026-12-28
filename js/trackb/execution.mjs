// SPDX-License-Identifier: MIT
// Per-VM execution policy. The kernel remains responsible for execute permission,
// publication under the current mapping, and promotion of hot blocks.
import {createColdBridge, readCirExecStats} from './cir-bridge.mjs';
import {createCirMemo} from './cir-memo.mjs';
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

export function createExecution(mode, compiler, createImports, memory, kernelExports, memoPolicy) {
  let calls = 0;
  const observed = Object.create(compiler, {
    compile: {value: (...args) => { ++calls; return compiler.compile(...args); }},
  });
  const imports = createImports(observed, memory);
  const hybrid = mode === 'hybrid';
  if (memoPolicy !== undefined && (mode !== 'memo' || !['large','reuse','reuse-pc75','reuse-pc50'].includes(memoPolicy)))
    throw new TypeError('Invalid memo policy for this execution mode');
  const linked = mode === 'jit' ? null : createLinkedMemo(imports, memory, {
    twoPage:true, shortBlocks:true, branchHints:hybrid || memoPolicy?.startsWith('reuse'),
    expanded:hybrid || memoPolicy !== undefined,
    admission:memoPolicy === 'reuse-pc75' ? 'pc75' : memoPolicy === 'reuse-pc50' ? 'pc50' : 'all',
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
      memo?.clear();
      linked?.snapshot.clear();
    },
    snapshot() {
      // Diagnostic records can outlive the VM. Keep mutable cache methods
      // and the closures they capture out of those records.
      const {clear: unused, ...linkCounters} = linked?.snapshot ?? {};
      return {mode, calls, stats:readCirExecStats(kernelExports(), memory()),
        linked:linked ? linkCounters : null,
        cold:hybrid ? bridge.snapshot() : null,
        coldMemo:memo?.snapshot() ?? null};
    },
  };
}
