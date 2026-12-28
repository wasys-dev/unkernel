// SPDX-License-Identifier: MIT
// Thin backend router & on-demand asset resolution for @wasys-dev/unkernel.

import { releaseBase } from "./wasys-release.ts";
import {
	AssetError,
	AssetResolver,
	getBackend,
	registerBackend,
	resolveBackendName,
	verifyAssetSha256,
	type AssetResolverOptions,
	type BackendAdapter,
	type BackendCapabilities,
	type BackendName,
} from "@wasys-dev/core";

export const UNKERNEL_BACKEND_CAPABILITIES: BackendCapabilities = {
	arches: ["x86_64", "arm64"],
	aot: false,
	standaloneElf: false,
	virgl: true,
	vulkan: true,
	snapshot: true,
};

/** Explicit trusted module pair for single-CPU x86-64. No implicit asset substitution. */
export interface WafexRuntime {
	kernel: WebAssembly.Module;
	compiler: WebAssembly.Module;
	mode: "jit" | "memo" | "hybrid";
	memoPolicy?: "large" | "reuse";
	moduleReuse?: "measure" | "ghost";
}

export interface WasysBackendOptions {
	wafexRuntime?: WafexRuntime;
	/** Keep a small, exact-byte-verified VM-local WebAssembly.Module LRU. Default: off. */
	allowModuleReuse?: boolean;
	/** Reuse idle Wasm instances only after bytecode state inspection proves them stateless. Default: off. */
	allowInstanceReuse?: boolean;
	/** Target guest architecture: "x86_64" (default Track B) or "arm64" (legacy kwemu). */
	arch?: "x86_64" | "arm64";
	/** Execution backend: "unkernel" (default in standalone SDK), "wasys" (if explicitly registered), or "auto". */
	backend?: BackendName;
	/** On-demand GPL asset resolution (custom baseUrl, per-asset overrides, offline mode). */
	assets?: AssetResolverOptions;
}

export interface UnkernelBootOptionsLike extends WasysBackendOptions {
	signal?: AbortSignal;
}

export type AssetResolverFactory = (opts?: AssetResolverOptions) => AssetResolver;

const TRACK_B_PINNED_ASSETS = {
	kernel32: {
		relPath: "x86_64/hybrid/kernel32.wasm",
		sha256: "7b8e0ebd7ca6108396f94a636a20aca92ff0b88b044a02851b24a87fc09d5b9d",
	},
	initrd: {
		relPath: "x86_64/initramfs-alpine-rc.cpio",
		sha256: "790cb5b005d42e8dba132a1af63af7994710e7f36a1061055f4695c92359ee6e",
	},
	compiler: {
		relPath: "x86_64/wafex/compiler.wasm",
		sha256: "09ae9acda3fec91e190d33751b8595dc8f7b4f05e0eeec035a3ffea75c559d45",
	},
} as const;

const u32 = (x: unknown): number => (typeof x === "bigint" ? Number(x) : (Number(x) >>> 0));

function readAssetBaseUrl(opts?: AssetResolverOptions): string | undefined {
	const envUrl = typeof process !== "undefined" ? process.env?.WASYS_ASSET_BASE_URL?.trim() : undefined;
	const raw = opts?.baseUrl?.trim() || envUrl;
	if (!raw) return undefined;
	return raw.endsWith("/") ? raw : raw + "/";
}

async function fetchVerifiedBytes(
	url: string,
	expectedSha256: string,
	kindLabel: string,
	assetKind: "wasys-kernel" | "unkernel-kernel",
	offline: boolean,
	signal?: AbortSignal,
	request: typeof fetch = globalThis.fetch,
): Promise<Uint8Array<ArrayBuffer>> {
	if (offline) {
		throw new AssetError(
			"offline",
			assetKind,
			"Offline mode blocks remote fetch for '" + kindLabel + "' (" + url + "). Provide a local path, Uint8Array, WebAssembly.Module, or disable offline mode.",
		);
	}
	let res: Response;
	try {
		res = await request(url, { signal });
	} catch (cause) {
		throw new AssetError("download", assetKind, "Failed to fetch " + kindLabel + " from " + url + ": " + String(cause), { cause });
	}
	if (!res.ok) {
		throw new AssetError("download", assetKind, "HTTP " + res.status + " fetching " + kindLabel + " from " + url);
	}
	const buf = await res.arrayBuffer();
	const bytes = new Uint8Array(buf);
	await verifyAssetSha256(assetKind, bytes, expectedSha256);
	return bytes;
}

async function loadWafexCompilerBytes(
	url: string,
	offline: boolean,
	signal?: AbortSignal,
	request: typeof fetch = globalThis.fetch,
): Promise<Uint8Array<ArrayBuffer>> {
	try {
		return await fetchVerifiedBytes(url, TRACK_B_PINNED_ASSETS.compiler.sha256, "compiler.wasm", "unkernel-kernel", offline, signal, request);
	} catch (err) {
		if (signal?.aborted || (err instanceof AssetError && err.code === "checksum")) throw err;
		// Optional fallback to locally installed MIT @wasys-dev/wafex-assets (zero reverse import of wasys!)
		try {
			const fsMod = await import(/* @vite-ignore */ "node:fs");
			const urlMod = await import(/* @vite-ignore */ "node:url");
			const pkgSpec = "@wasys-dev/wafex-assets/compiler.wasm";
			const resolved = (import.meta as ImportMeta & { resolve?: (s: string) => string }).resolve?.(pkgSpec);
			if (resolved && resolved.startsWith("file:")) {
				const raw = fsMod.readFileSync(urlMod.fileURLToPath(resolved));
				const ab = new ArrayBuffer(raw.byteLength);
				const bytes = new Uint8Array(ab);
				bytes.set(raw);
				await verifyAssetSha256("unkernel-kernel", bytes, TRACK_B_PINNED_ASSETS.compiler.sha256);
				return bytes;
			}
		} catch {}
		throw err;
	}
}

export async function applyOnDemandUnkernelAssetOptions<TOpts extends UnkernelBootOptionsLike>(
	opts: TOpts,
	resolver: AssetResolver,
	bundledPresent = false,
): Promise<TOpts> {
	const effective = { ...opts } as Record<string, unknown>;
	const shouldResolve = !bundledPresent || opts.assets !== undefined;

	if (!effective.kernel && shouldResolve) {
		effective.kernel = await resolver.resolveWasmModule("unkernel-kernel");
	}

	if (effective.gl && shouldResolve) {
		const glObj = typeof effective.gl === "object" && effective.gl !== null
			? { ...(effective.gl as Record<string, unknown>) }
			: {};
		if (!glObj.renderer && !glObj.module) {
			glObj.module = resolver.resolveUrl("virgl-js");
		}
		if (!glObj.renderer && !glObj.wasm) {
			glObj.wasm = resolver.resolveUrl("virgl-wasm");
		}
		effective.gl = glObj;
	}

	if (effective.vk && shouldResolve) {
		const vkObj = typeof effective.vk === "object" && effective.vk !== null
			? { ...(effective.vk as Record<string, unknown>) }
			: {};
		if (!vkObj.shaderWasm) {
			vkObj.shaderWasm = resolver.resolveUrl("naga-wasm");
		}
		effective.vk = vkObj;
	}

	return effective as TOpts;
}

async function bootTrackBX86_64<TOpts extends UnkernelBootOptionsLike, THandle>(
	opts: TOpts,
	unkernelBootFn: (opts: TOpts) => Promise<THandle>,
): Promise<THandle> {
	const baseUrl = readAssetBaseUrl(opts.assets);
	// Release downloads have a flat namespace. Custom mirrors preserve their directory layout.
	const assetUrl = (asset: { relPath: string }) => baseUrl
		? baseUrl + asset.relPath
		: releaseBase + asset.relPath.slice(asset.relPath.lastIndexOf("/") + 1);
	const offline = Boolean(opts.assets?.offline) || opts.assets?.allowRemote === false;
	const request = opts.assets?.fetch ?? globalThis.fetch;
	const signal = opts.signal ?? opts.assets?.signal;
	const optsRec = opts as Record<string, unknown>;
	if (opts.allowModuleReuse !== undefined && typeof opts.allowModuleReuse !== "boolean")
		throw new TypeError("allowModuleReuse must be a boolean when provided");
	if (opts.allowInstanceReuse !== undefined && typeof opts.allowInstanceReuse !== "boolean")
		throw new TypeError("allowInstanceReuse must be a boolean when provided");
	if (opts.allowInstanceReuse && !opts.allowModuleReuse)
		throw new TypeError("allowInstanceReuse requires allowModuleReuse");
	const pair = opts.wafexRuntime;
	const [kernelBytes, initrdBytes, compilerBytes] = await Promise.all([
		pair?.kernel ?? fetchVerifiedBytes(assetUrl(TRACK_B_PINNED_ASSETS.kernel32), TRACK_B_PINNED_ASSETS.kernel32.sha256, "x86_64/hybrid/kernel32.wasm", "unkernel-kernel", offline, signal, request),
		optsRec.initrd !== undefined
			? Promise.resolve(null)
			: fetchVerifiedBytes(assetUrl(TRACK_B_PINNED_ASSETS.initrd), TRACK_B_PINNED_ASSETS.initrd.sha256, "x86_64/initramfs-alpine-rc.cpio", "unkernel-kernel", offline, signal, request),
		pair?.compiler ?? loadWafexCompilerBytes(assetUrl(TRACK_B_PINNED_ASSETS.compiler), offline, signal, request),
	]);

	const [kernelMod, compilerMod, snapshotCompilerMod, snapshotBlockMod, slotHostMod] = await Promise.all([
		kernelBytes instanceof WebAssembly.Module ? kernelBytes : WebAssembly.compile(kernelBytes),
		compilerBytes instanceof WebAssembly.Module ? compilerBytes : WebAssembly.compile(compilerBytes),
		import("../trackb/snapshot-compiler.mjs" as string),
		import("../trackb/snapshot-block.mjs" as string),
		import("../trackb/slot_host.mjs" as string),
	]);

	const policy = pair ? await import("../trackb/execution.mjs" as string) : null;
	if (pair) policy.checkRuntime(kernelMod, compilerMod, pair.mode);
	let memory: WebAssembly.Memory | null = null;
	let kernelRef: { exports?: Record<string, unknown> } | null = null;
	const hostRuntime = await slotHostMod.createWafexHostRuntime(() => kernelRef, {
		general: true,
		moduleReuse: pair?.moduleReuse,
		allowModuleReuse: opts.allowModuleReuse ?? false,
		allowInstanceReuse: opts.allowInstanceReuse ?? false,
		snapshotBlock: snapshotBlockMod,
		memory: () => memory,
		multiblock: true,
		hoistFastMem: true,
		tailChaining: true,
		mem32Table32: true,
	});
	const compiler = await snapshotCompilerMod.createSnapshotCompiler(compilerMod, {
		dispatch: true,
		memoryProvider: "external",
		externalProfile: "general",
		multiblock: true,
		hoistFastMem: true,
		inlineTlb: false,
		tailChaining: true,
		mem32Table32: true,
	});

	const execution = pair ? policy.createExecution(pair.mode, compiler,
		snapshotCompilerMod.createSnapshotImports, () => memory, () => kernelRef?.exports, pair.memoPolicy) : null;
	const compileImports = execution?.imports ?? snapshotCompilerMod.createSnapshotImports(compiler, () => memory);
	const prevExtra = optsRec.extraImports as ((imports: Record<string, Record<string, unknown>>, kernel: unknown) => void) | undefined;
	const extraImports = (imports: Record<string, Record<string, unknown>>, kernel: unknown) => {
		const envMod = (imports.env ??= {});
		const unkernelMod = (imports.unkernel ??= {});
		memory = (envMod.memory as WebAssembly.Memory) ?? null;
		kernelRef = kernel as { exports?: Record<string, unknown> };
		unkernelMod.kw_host_jit_caps = () => 0;
		unkernelMod.kw_host_jit_compile = hostRuntime.imports.kw_host_jit_compile;
		unkernelMod.kw_host_jit_free = hostRuntime.imports.kw_host_jit_free;
		imports.wafex = {
			mode0_enabled: () => 1,
			direct_chaining_mode: () => 3,
			multiblock_enabled: () => 3,
			...compileImports,
			...hostRuntime.imports.wafex,
		};
		prevExtra?.(imports, kernel);
	};

	let finalCounters: unknown;
	let finalized = false;
	let finalizeError: Error | null = null;
	let compilerClosedClean = false;
	let slotStats: { active: number; installed: number; released: number } | null = null;
	const finalize = () => {
		if (finalized) {
			if (finalizeError) throw finalizeError;
			return;
		}
		finalized = true;
		const errors: string[] = [];
		const exps = kernelRef?.exports as Record<string, (...a: unknown[]) => unknown> | undefined;
		if (execution) {
			try { finalCounters = {...execution.snapshot(),
          ...(pair?.moduleReuse ? {moduleReuse:hostRuntime.stats().moduleReuse} : {})}; }
			catch (error) { errors.push("execution statistics: " + String(error)); }
		}
		try {
			if (typeof exps?.kwfex_abi10_backend_shutdown === "function") {
				const shutdownRc = Number(exps.kwfex_abi10_backend_shutdown());
				if (shutdownRc !== 0) {
					errors.push("kwfex_abi10_backend_shutdown returned non-zero rc=" + shutdownRc);
				}
			} else {
				errors.push("missing kwfex_abi10_backend_shutdown export on Track B kernel");
			}
			if (memory && typeof exps?.kwfex_slot_stats === "function") {
				const a = Array.from(new BigUint64Array(memory.buffer, u32(exps.kwfex_slot_stats()), 7), Number);
				const active = a[0] ?? 0;
				const installed = a[1] ?? 0;
				const released = a[2] ?? 0;
				slotStats = { active, installed, released };
				if (active !== 0) errors.push("Track B slot leak on shutdown: active=" + active + " (expected 0)");
				if (installed !== released) errors.push("Track B slot imbalance on shutdown: installed=" + installed + " != released=" + released);
			} else {
				errors.push("missing kwfex_slot_stats export or linear memory on Track B kernel");
			}
		} catch (e) {
			errors.push("Track B shutdown/slot check threw: " + String(e));
		}
		try {
			execution?.release();
		} catch (e) {
			errors.push("Execution cache release failed: " + String(e));
		}
		try {
			compiler.close();
			compilerClosedClean = true;
		} catch (e) {
			compilerClosedClean = false;
			errors.push("compiler.close() failed: " + String(e));
		}
		// The slot owner restores only its own entries. Other table entries belong to Linux.
		try {
			hostRuntime.assertShutdown();
		} catch (e) {
			errors.push("Host slot imbalance: " + String(e));
		}
		if (errors.length > 0) {
			finalizeError = new Error("Track B finalize() failed closed: " + errors.join("; "));
			throw finalizeError;
		}
	};

	try {
		const effectiveOpts = {
			...opts,
			kernel: kernelMod,
			...(initrdBytes ? { initrd: initrdBytes } : {}),
			cmdline: (optsRec.cmdline as string | undefined) ?? "console=hvc0 rdinit=/init",
			jit: true,
			extraImports,
		} as TOpts;
		const vm = await unkernelBootFn(effectiveOpts);
		const rec = vm as unknown as Record<string, unknown>;
		if (execution) Object.defineProperty(rec, "executionStats", {
			get: () => finalized ? finalCounters : {...execution.snapshot(),
        ...(pair?.moduleReuse ? {moduleReuse:hostRuntime.stats().moduleReuse} : {})},
		});
		Object.defineProperty(rec, "compilerClosedClean", {
			configurable: true,
			enumerable: true,
			get: () => compilerClosedClean,
		});
		Object.defineProperty(rec, "slotStats", {
			configurable: true,
			enumerable: true,
			get: () => slotStats,
		});
		if (opts.allowModuleReuse) Object.defineProperty(rec, "boundedModuleReuseStats", {
			configurable: true,
			enumerable: true,
			get: () => hostRuntime.stats().boundedModuleReuse ?? null,
		});
		if (opts.allowInstanceReuse) Object.defineProperty(rec, "instanceReuseStats", {
			configurable: true,
			enumerable: true,
			get: () => hostRuntime.stats().instanceReuse ?? null,
		});
		const origExited = rec.exited as Promise<unknown> | undefined;
		if (origExited && typeof origExited.then === "function") {
			rec.exited = origExited.then((res) => { finalize(); return res; }, (err) => { finalize(); throw err; });
		}
		const origClose = typeof rec.close === "function" ? rec.close.bind(vm) : null;
		rec.close = async () => {
			try {
				if (origClose) return await origClose();
				if (!finalized && typeof rec.stop === "function") return await rec.stop();
			} finally {
				finalize();
			}
		};
		return vm;
	} catch (e) {
		try {
			finalize();
		} catch (cleanup) {
			throw new AggregateError([e, cleanup], "Kernel startup and cleanup failed", { cause: e });
		}
		throw e;
	}
}

const adapters = new WeakMap<object, BackendAdapter<unknown, unknown>>();

export function registerUnkernelBackend<TOpts extends UnkernelBootOptionsLike, THandle>(
	unkernelBootFn: (opts: TOpts) => Promise<THandle>,
	hasBundledKernelFn?: () => boolean,
	createAssetResolver?: AssetResolverFactory,
): BackendAdapter<TOpts, THandle> {
	const existing = adapters.get(unkernelBootFn);
	if (existing) return existing as BackendAdapter<TOpts, THandle>;
	const adapter = registerBackend<TOpts, THandle>({
		name: "unkernel",
		version: "0.3.0-alpha.1",
		license: "MIT",
		capabilities: UNKERNEL_BACKEND_CAPABILITIES,
		createKernel: async (_platform, opts = {} as TOpts) => {
			if (!(opts as Record<string, unknown>).kernel && (opts.arch ?? "x86_64") === "x86_64") {
				return bootTrackBX86_64(opts, unkernelBootFn);
			}
			const bundledPresent = hasBundledKernelFn ? hasBundledKernelFn() : false;
			const resolver = createAssetResolver
				? createAssetResolver(opts.assets)
				: new AssetResolver(opts.assets);
			const effectiveOpts = await applyOnDemandUnkernelAssetOptions(opts, resolver, bundledPresent);
			return unkernelBootFn(effectiveOpts);
		},
	});
	adapters.set(unkernelBootFn, adapter as BackendAdapter<unknown, unknown>);
	return adapter;
}

export async function createKernelWithWasysSwitch<TOpts extends UnkernelBootOptionsLike, THandle>(
	unkernelBootFn: (opts: TOpts) => Promise<THandle>,
	opts: TOpts = {} as TOpts,
	_env: "node" | "web",
	hasBundledKernelFn?: () => boolean,
	createAssetResolver?: AssetResolverFactory,
): Promise<THandle> {
	if (opts.wafexRuntime !== undefined) {
		const config = opts as Record<string, unknown>;
		if (!opts.wafexRuntime || !(opts.wafexRuntime.kernel instanceof WebAssembly.Module)
			|| !(opts.wafexRuntime.compiler instanceof WebAssembly.Module)
			|| config.kernel !== undefined || (opts.arch ?? "x86_64") !== "x86_64"
			|| (config.cpus ?? 1) !== 1) throw new TypeError("Expected one x86-64 CPU and a matched wafex module pair");
	}
	const localAdapter = registerUnkernelBackend(unkernelBootFn, hasBundledKernelFn, createAssetResolver);
	const envBackend = typeof process !== "undefined" ? process.env?.WASYS_BACKEND?.trim() : undefined;
	const requested = !opts.backend && !envBackend ? "unkernel" : resolveBackendName(opts.backend);

	if (requested === "wasys" || requested === "auto") {
		const wasysAdapter = getBackend<TOpts, THandle>("wasys");
		if (wasysAdapter) {
			return wasysAdapter.createKernel(undefined, opts);
		}
		if (requested === "wasys") {
			throw new Error(
				"Backend 'wasys' is not registered in @wasys-dev/unkernel.",
			);
		}
	}

	// Importing /web and /node in either order must not switch the other entry point's platform.
	const adapter = requested === "auto" || requested === "unkernel"
		? localAdapter
		: getBackend<TOpts, THandle>(requested);
	if (!adapter) {
		throw new Error(`Unknown backend '${requested}'. Available backends: wasys, unkernel.`);
	}
	return adapter.createKernel(undefined, opts);
}
