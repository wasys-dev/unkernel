// SPDX-License-Identifier: MIT
// Per-VM execution policy. The kernel remains responsible for execute permission,
// publication under the current mapping, and promotion of hot blocks.
import {createColdBridge, readCirExecStats} from './cir-bridge.mjs';
import {createCirMemo} from './cir-memo.mjs';
import {createRelocationMemo} from './cir-relocation.mjs';
import {createLinkedMemo} from './linked-memo.mjs';
import {PC_PRERA_CI_ENABLED, PC_PRERA_CI_MODE} from './pc-prera-ci.mjs';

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

export function createExecution(mode, compiler, createImports, memory, kernelExports,
                                {shadowRelocation = false} = {}) {
  if (typeof shadowRelocation !== 'boolean') throw new TypeError('shadowRelocation must be a boolean');
  const hybrid = mode === 'hybrid';
  if (PC_PRERA_CI_ENABLED && !hybrid)
    throw Error('PC Pre-RA CI experiment requires hybrid execution');
  if (PC_PRERA_CI_ENABLED && PC_PRERA_CI_MODE >= 2 && compiler.supportsCirRelocation !== true)
    throw Error('PC relocation CI requires compiler relocation support');
  const relocationEnabled = hybrid && (PC_PRERA_CI_ENABLED
    ? PC_PRERA_CI_MODE >= 2 : compiler.supportsCirRelocation === true);
  // CI only. This separate untimed boot admits only drafts whose producer
  // actually stopped before register allocation. Never infer provenance from
  // the relocation mask: the post-RA exporter can use the same mask.
  const verifyPreRA = PC_PRERA_CI_ENABLED && typeof process !== 'undefined' &&
    process.env?.WAFEX_CI_PRE_ONLY_SHADOW === '1';
  if (verifyPreRA) {
    if (PC_PRERA_CI_MODE !== 3 || !relocationEnabled ||
        typeof compiler.getPreRAColdStats !== 'function')
      throw Error('Pre-RA shadow requires both compiler and relocation support');
    shadowRelocation = true;
  }
  if (shadowRelocation && !relocationEnabled)
    throw Error('CIR relocation shadow requires a supporting hybrid compiler');
  let calls = 0;
  const observed = Object.create(compiler, {
    compile: {value: (...args) => { ++calls; return compiler.compile(...args); }},
  });
  const imports = createImports(observed, memory);
  const linked = mode === 'jit' ? null : createLinkedMemo(imports, memory, {
    twoPage:true, branchHints:hybrid, expanded:hybrid,
  });
  const backend = linked?.imports ?? imports;
  const memo = hybrid ? createCirMemo({expanded:true,segmented:true}) : null;
  const relocationMemo = relocationEnabled ? createRelocationMemo() : null;
  const bridge = hybrid && createColdBridge({
    compiler, memory, kernelExports, memo, relocationMemo, shadowRelocation, verifyPreRA, trialEnabled:true, probe:true,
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
      relocationMemo?.clear();
      linked?.snapshot.clear();
    },
    snapshot() {
      // Diagnostic records can outlive the VM. Keep mutable cache methods
      // and the closures they capture out of those records.
      const {clear: unused, ...linkCounters} = linked?.snapshot ?? {};
      return {mode, calls, stats:readCirExecStats(kernelExports(), memory()),
        ...(PC_PRERA_CI_ENABLED ? {preRA:compiler.getPreRAColdStats?.() ?? null} : {}),
        linked:linked ? linkCounters : null,
        cold:hybrid ? bridge.snapshot() : null,
        coldMemo:memo?.snapshot() ?? null,
        relocationMemo:relocationMemo?.snapshot() ?? null};
    },
  };
}
