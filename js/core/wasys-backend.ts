// SPDX-License-Identifier: MIT
// Thin dual-backend router & on-demand GPL asset resolution for @wasys-dev/unkernel.

import {
	AssetResolver,
	getBackend,
	registerBackend,
	resolveBackendName,
	type AssetResolverOptions,
	type BackendAdapter,
	type BackendCapabilities,
	type BackendName,
} from "@wasys-dev/core";

export const UNKERNEL_BACKEND_CAPABILITIES: BackendCapabilities = {
	arches: ["arm64"],
	aot: false,
	standaloneElf: false,
	virgl: true,
	vulkan: true,
	snapshot: true,
};

export interface WasysBackendOptions {
	/** Execution backend: `"wasys"` (default, standard Linux + wafex), `"unkernel"` (kwemu), or `"auto"`. */
	backend?: BackendName;
	/** On-demand GPL asset resolution (custom `baseUrl`, per-asset overrides, `offline` mode). */
	assets?: AssetResolverOptions;
}

export interface UnkernelBootOptionsLike extends WasysBackendOptions {
	signal?: AbortSignal;
}

export type AssetResolverFactory = (opts?: AssetResolverOptions) => AssetResolver;

/**
 * Populate on-demand GPL asset URLs/modules (`unkernel.wasm`, `virgl.mjs`, `virgl.wasm`, `kwvk-naga.wasm`)
 * when bundled files are absent or `opts.assets` is explicitly configured.
 */
export async function applyOnDemandUnkernelAssetOptions<TOpts extends UnkernelBootOptionsLike>(
	opts: TOpts,
	resolver: AssetResolver,
	bundledPresent = false,
): Promise<TOpts> {
	let effective = { ...opts } as Record<string, unknown>;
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
			const bundledPresent = hasBundledKernelFn ? hasBundledKernelFn() : false;
			const resolver = createAssetResolver
				? createAssetResolver(opts.assets)
				: new AssetResolver(opts.assets);
			const effectiveOpts = await applyOnDemandUnkernelAssetOptions(opts, resolver, bundledPresent);
			return unkernelBootFn(effectiveOpts);
		},
	});
}

async function tryAutoRegisterWasys(env: "node" | "web"): Promise<boolean> {
	if (getBackend("wasys")) return true;
	const spec = env === "node" ? "wasys" : "wasys/web";
	try {
		await import(/* @vite-ignore */ spec);
		return Boolean(getBackend("wasys"));
	} catch {
		return false;
	}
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
	env: "node" | "web",
	hasBundledKernelFn?: () => boolean,
	createAssetResolver?: AssetResolverFactory,
): Promise<THandle> {
	registerUnkernelBackend(unkernelBootFn, hasBundledKernelFn, createAssetResolver);
	const envBackend = typeof process !== "undefined" ? process.env?.WASYS_BACKEND?.trim() : undefined;
	const requested =
		!opts.backend && !envBackend && isUnkernelAbiModule((opts as { kernel?: unknown }).kernel)
			? "unkernel"
			: resolveBackendName(opts.backend);

	if (requested === "wasys" || requested === "auto") {
		await tryAutoRegisterWasys(env);
		const wasysAdapter = getBackend<TOpts, THandle>("wasys");
		if (wasysAdapter) {
			return wasysAdapter.createKernel(undefined, opts);
		}
		if (requested === "wasys") {
			throw new Error(
				"Backend 'wasys' is not available. Install 'wasys' (npm i wasys) or pass { backend: 'unkernel' } to run on the legacy kwemu backend.",
			);
		}
	}

	const adapter = getBackend<TOpts, THandle>(requested === "auto" ? "unkernel" : requested);
	if (!adapter) {
		throw new Error(`Unknown backend '${requested}'. Available backends: wasys, unkernel.`);
	}
	return adapter.createKernel(undefined, opts);
}
