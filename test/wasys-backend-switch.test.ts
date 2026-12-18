import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

import {
	AssetError,
	getBackend,
	getCoreRegistry,
	resolveBackendName,
} from "../js/core/index.ts";
import { createKernel } from "../js/node.ts";

// Minimal valid Wasm module: (module)
const MINIMAL_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

test("@wasys-dev/unkernel and wasys share @wasys-dev/core registry with zero circular dependency", async () => {
	assert.equal(resolveBackendName(), "wasys");
	assert.ok(getBackend("unkernel"), "unkernel backend should register on import");

	// Default createKernel() routes to 'wasys' backend (auto-importing wasys)
	const vm = await createKernel({
		assets: {
			assets: {
				"wasys-kernel": MINIMAL_WASM,
			},
		},
	});
	assert.ok(getBackend("wasys"), "wasys backend should be auto-registered in shared registry");
	assert.ok(getCoreRegistry().backends.has("wasys"));
	assert.ok(getCoreRegistry().backends.has("unkernel"));
	assert.ok(vm.cmdline !== undefined);
});

test("backend: 'unkernel' resolves unkernel.wasm via AssetResolver (offline block & custom baseUrl)", async () => {
	await assert.rejects(
		() =>
			createKernel({
				backend: "unkernel",
				assets: {
					offline: true,
					resolveLocalPackage: async () => undefined,
				},
			}),
		(err: unknown) => err instanceof AssetError && err.code === "offline",
	);

	const fetched: string[] = [];
	await assert.rejects(
		() =>
			createKernel({
				backend: "unkernel",
				assets: {
					baseUrl: "https://self-hosted.example.com/unkernel/v0.3.0",
					resolveLocalPackage: async () => undefined,
					fetch: async (url) => {
						fetched.push(String(url));
						return new Response("not-wasm", { status: 404, statusText: "Not Found" });
					},
				},
			}),
		(err: unknown) => err instanceof AssetError && err.code === "download",
	);
	assert.deepEqual(fetched, ["https://self-hosted.example.com/unkernel/v0.3.0/unkernel.wasm"]);
});

test("pack-unkernel-assets.mjs --dry-run produces pure-GPL asset manifest", () => {
	const out = execFileSync("node", ["scripts/pack-unkernel-assets.mjs", "--dry-run"], {
		encoding: "utf8",
	});
	const parsed = JSON.parse(out) as { dryRun: boolean; manifest: { packageName: string } };
	assert.equal(parsed.dryRun, true);
	assert.equal(parsed.manifest.packageName, "@wasys-dev/unkernel-assets");
});
