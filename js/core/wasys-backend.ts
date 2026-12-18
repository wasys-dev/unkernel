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

let registeredUnkernel = false;

export function registerUnkernelBackend<TOpts extends UnkernelBootOptionsLike, THandle>(
	unkernelBootFn: (opts: TOpts) => Promise<THandle>,
	hasBundledKernelFn?: () => boolean,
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
			let effectiveOpts = opts;
			const bundledPresent = hasBundledKernelFn ? hasBundledKernelFn() : false;
			if (!(effectiveOpts as { kernel?: unknown }).kernel && (!bundledPresent || effectiveOpts.assets)) {
				const resolver = new AssetResolver(effectiveOpts.assets);
				const mod = await resolver.resolveWasmModule("unkernel-kernel");
				effectiveOpts = { ...effectiveOpts, kernel: mod };
			}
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

export async function createKernelWithWasysSwitch<TOpts extends UnkernelBootOptionsLike, THandle>(
	unkernelBootFn: (opts: TOpts) => Promise<THandle>,
	opts: TOpts = {} as TOpts,
	env: "node" | "web",
	hasBundledKernelFn?: () => boolean,
): Promise<THandle> {
	registerUnkernelBackend(unkernelBootFn, hasBundledKernelFn);
	const requested = resolveBackendName(opts.backend);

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
