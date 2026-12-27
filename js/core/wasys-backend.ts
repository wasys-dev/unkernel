// SPDX-License-Identifier: MIT
// Thin backend router & on-demand asset resolution for @wasys-dev/unkernel (RC010-U1 / RC5-ASSET-WIRE-003).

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

export interface WasysBackendOptions {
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
): Promise<Uint8Array<ArrayBuffer>> {
	if (offline) {
		throw new AssetError(
			"download",
			assetKind,
			"Offline mode blocks remote fetch for '" + kindLabel + "' (" + url + "). Provide a local path, Uint8Array, WebAssembly.Module, or disable offline mode.",
		);
	}
	let res: Response;
	try {
		res = await fetch(url, { signal });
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
	baseUrl: string,
	offline: boolean,
	signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
	const url = baseUrl + TRACK_B_PINNED_ASSETS.compiler.relPath;
	try {
		return await fetchVerifiedBytes(url, TRACK_B_PINNED_ASSETS.compiler.sha256, "compiler.wasm", "unkernel-kernel", offline, signal);
	} catch (err) {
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
	createAssetResolver?: AssetResolverFactory,
): Promise<THandle> {
	const baseUrl = readAssetBaseUrl(opts.assets);
	const offline = Boolean(opts.assets?.offline);
	if (!baseUrl) {
		// Delegate to AssetResolver so callers receive standard AssetError { code: "download", kind: "unkernel-kernel" }
		// with ZERO silent fallback to ARM64!
		const resolver = createAssetResolver ? createAssetResolver(opts.assets) : new AssetResolver(opts.assets);
		await resolver.resolveWasmModule("unkernel-kernel");
		throw new AssetError("download", "unkernel-kernel", "Missing x86_64 Track B assets: set WASYS_ASSET_BASE_URL or opts.assets.baseUrl (no silent ARM64 fallback).");
	}

	const optsRec = opts as Record<string, unknown>;
	const [kernelBytes, initrdBytes, compilerBytes] = await Promise.all([
		fetchVerifiedBytes(baseUrl + TRACK_B_PINNED_ASSETS.kernel32.relPath, TRACK_B_PINNED_ASSETS.kernel32.sha256, "x86_64/hybrid/kernel32.wasm", "unkernel-kernel", offline, opts.signal),
		optsRec.initrd !== undefined
			? Promise.resolve(null)
			: fetchVerifiedBytes(baseUrl + TRACK_B_PINNED_ASSETS.initrd.relPath, TRACK_B_PINNED_ASSETS.initrd.sha256, "x86_64/initramfs-alpine-rc.cpio", "unkernel-kernel", offline, opts.signal),
		loadWafexCompilerBytes(baseUrl, offline, opts.signal),
	]);

	const [kernelMod, compilerMod, snapshotCompilerMod, snapshotBlockMod, slotHostMod] = await Promise.all([
		WebAssembly.compile(kernelBytes),
		WebAssembly.compile(compilerBytes),
		import("../trackb/snapshot-compiler.mjs" as string),
		import("../trackb/snapshot-block.mjs" as string),
		import("../trackb/slot_host.mjs" as string),
	]);

	let memory: WebAssembly.Memory | null = null;
	let kernelRef: { exports?: Record<string, unknown> } | null = null;
	const hostRuntime = await slotHostMod.createWafexHostRuntime(() => kernelRef, {
		general: true,
		snapshotBlock: snapshotBlockMod,
		memory: () => memory,
		multiblock: true,
		hoistFastMem: true,
		tailChaining: true,
		mem32Table32: true,
	});
	const compiler = snapshotCompilerMod.createSnapshotCompiler(compilerMod, {
		dispatch: true,
		memoryProvider: "external",
		externalProfile: "general",
		multiblock: true,
		hoistFastMem: true,
		inlineTlb: false,
		tailChaining: true,
		mem32Table32: true,
	});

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
			take_consumed_bytes: () => compiler.getLastDecodedBytes?.() ?? 0,
			compile_snapshot: (pc: bigint, ptr: number, length: number, countPtr: number, output: number, capacity: number, maxInstructions: number) => {
				if (!memory) return 0;
				const guestBytes = new Uint8Array(memory.buffer, u32(ptr), u32(length)).slice();
				const compiled = compiler.compile(pc, guestBytes, Math.min(64, Number(maxInstructions)), memory.buffer.byteLength / 65536, {
					multiblock: true,
					hoistFastMem: true,
					inlineTlb: false,
					tailChaining: true,
					mem32Table32: true,
				});
				if (compiled.needPage !== undefined) return -1;
				if (compiled.block.length > u32(capacity)) return 0;
				new Uint8Array(memory.buffer, u32(output), compiled.block.length).set(compiled.block);
				new DataView(memory.buffer).setUint32(u32(countPtr), compiled.telemetry.decoded, true);
				return compiled.block.length;
			},
			...hostRuntime.imports.wafex,
		};
		prevExtra?.(imports, kernel);
	};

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
			compiler.close();
			compilerClosedClean = true;
		} catch (e) {
			compilerClosedClean = false;
			errors.push("compiler.close() failed: " + String(e));
		}
		try {
			const tbl = kernelRef?.exports?.__indirect_function_table as WebAssembly.Table | undefined;
			if (tbl && typeof tbl.set === "function") {
				for (let j = 0; j < tbl.length; j++) {
					try { tbl.set(j, null); } catch {}
				}
			}
		} catch {}
		try {
			hostRuntime.dispose?.();
		} catch (e) {
			errors.push("hostRuntime.dispose() failed: " + String(e));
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
		const origExited = rec.exited as Promise<unknown> | undefined;
		if (origExited && typeof origExited.then === "function") {
			rec.exited = origExited.then((res) => { finalize(); return res; }, (err) => { finalize(); throw err; });
		}
		const origClose = typeof rec.close === "function" ? rec.close.bind(vm) : null;
		rec.close = async () => {
			finalize();
			if (origClose) return origClose();
		};
		return vm;
	} catch (e) {
		finalize();
		throw e;
	}
}

let registeredUnkernel = false;

export function registerUnkernelBackend<TOpts extends UnkernelBootOptionsLike, THandle>(
	unkernelBootFn: (opts: TOpts) => Promise<THandle>,
	hasBundledKernelFn?: () => boolean,
	createAssetResolver?: AssetResolverFactory,
): BackendAdapter<TOpts, THandle> {
	const existing = getBackend<TOpts, THandle>("unkernel");
	if (existing && registeredUnkernel) {
		return existing;
	}
	registeredUnkernel = true;
	return registerBackend<TOpts, THandle>({
		name: "unkernel",
		version: "0.3.0",
		license: "MIT",
		capabilities: UNKERNEL_BACKEND_CAPABILITIES,
		createKernel: async (_platform, opts = {} as TOpts) => {
			if (!(opts as Record<string, unknown>).kernel && (opts.arch ?? "x86_64") === "x86_64") {
				return bootTrackBX86_64(opts, unkernelBootFn, createAssetResolver);
			}
			const bundledPresent = hasBundledKernelFn ? hasBundledKernelFn() : false;
			const resolver = createAssetResolver
				? createAssetResolver(opts.assets)
				: new AssetResolver(opts.assets);
			const effectiveOpts = await applyOnDemandUnkernelAssetOptions(opts, resolver, bundledPresent);
			return unkernelBootFn(effectiveOpts);
		},
	});
}

function isUnkernelAbiModule(kernel: unknown): boolean {
	if (
		typeof WebAssembly === "undefined" ||
		typeof WebAssembly.Module !== "function" ||
		!(kernel instanceof WebAssembly.Module)
	) {
		return false;
	}
	try {
		return WebAssembly.Module.exports(kernel).some(
			(exp) => exp.name === "kw_resume" || exp.name === "wasm_host_irqs",
		);
	} catch {
		return false;
	}
}

export async function createKernelWithWasysSwitch<TOpts extends UnkernelBootOptionsLike, THandle>(
	unkernelBootFn: (opts: TOpts) => Promise<THandle>,
	opts: TOpts = {} as TOpts,
	_env: "node" | "web",
	hasBundledKernelFn?: () => boolean,
	createAssetResolver?: AssetResolverFactory,
): Promise<THandle> {
	registerUnkernelBackend(unkernelBootFn, hasBundledKernelFn, createAssetResolver);
	const envBackend = typeof process !== "undefined" ? process.env?.WASYS_BACKEND?.trim() : undefined;
	const requested =
		!opts.backend && !envBackend
			? "unkernel"
			: (!opts.backend && !envBackend && isUnkernelAbiModule((opts as { kernel?: unknown }).kernel)
				? "unkernel"
				: resolveBackendName(opts.backend));

	if (requested === "wasys" || requested === "auto") {
		const wasysAdapter = getBackend<TOpts, THandle>("wasys");
		if (wasysAdapter) {
			return wasysAdapter.createKernel(undefined, opts);
		}
		if (requested === "wasys") {
			throw new Error(
				"Backend 'wasys' is not registered in @wasys-dev/unkernel (reverse auto-import of 'wasys' is disabled per WASYS-V0.1.0-RC.md:35).",
			);
		}
	}

	const adapter = getBackend<TOpts, THandle>(requested === "auto" ? "unkernel" : requested);
	if (!adapter) {
		throw new Error(`Unknown backend '${requested}'. Available backends: wasys, unkernel.`);
	}
	return adapter.createKernel(undefined, opts);
}
