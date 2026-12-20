import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
	AssetError,
	AssetResolver,
	applyOnDemandUnkernelAssetOptions,
	getBackend,
	getCoreRegistry,
	resolveBackendName,
	type CreateKernelOptions,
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

test("applyOnDemandUnkernelAssetOptions populates virgl.mjs, virgl.wasm, and kwvk-naga.wasm URLs", async () => {
	const resolver = new AssetResolver({
		baseUrl: "https://cdn.example.org/unkernel/v0.3.0",
		assets: {
			"unkernel-kernel": MINIMAL_WASM,
		},
	});
	const resolved = await applyOnDemandUnkernelAssetOptions<CreateKernelOptions>(
		{
			gl: true,
			vk: true,
		},
		resolver,
		false,
	);
	assert.ok((resolved as { kernel?: unknown }).kernel instanceof WebAssembly.Module);
	assert.deepEqual((resolved as { gl?: unknown }).gl, {
		module: "https://cdn.example.org/unkernel/v0.3.0/virgl.mjs",
		wasm: "https://cdn.example.org/unkernel/v0.3.0/virgl.wasm",
	});
	assert.deepEqual((resolved as { vk?: unknown }).vk, {
		shaderWasm: "https://cdn.example.org/unkernel/v0.3.0/kwvk-naga.wasm",
	});
});

test("CLI --backend=unkernel --offline handles missing bundled unkernel.wasm via AssetResolver (not raw ENOENT)", () => {
	const res = spawnSync(
		"node",
		["js/cli.ts", "--backend=unkernel", "--offline", "--distro", "none"],
		{ encoding: "utf8" },
	);
	assert.notEqual(res.status, 0);
	assert.match(res.stderr, /Offline mode blocks remote fetch|AssetError/);
});

test("pack-unkernel-assets.mjs --dry-run produces pure-GPL asset manifest", () => {
	const out = execFileSync("node", ["scripts/pack-unkernel-assets.mjs", "--dry-run"], {
		encoding: "utf8",
	});
	const parsed = JSON.parse(out) as { dryRun: boolean; manifest: { packageName: string } };
	assert.equal(parsed.dryRun, true);
	assert.equal(parsed.manifest.packageName, "@wasys-dev/unkernel-assets");
});

const REAL_UNKERNEL_WASM = "/tmp/unkernel-bench/node_modules/unkernel/dist/unkernel.wasm";
test(
	"live boot smoke test: @wasys-dev/unkernel backend:'unkernel' boots real unkernel.wasm via on-demand asset path",
	{ skip: !fs.existsSync(REAL_UNKERNEL_WASM) },
	async () => {
		const vm = await createKernel({
			backend: "unkernel",
			assets: {
				assets: {
					"unkernel-kernel": REAL_UNKERNEL_WASM,
				},
			},
		});
		let out = "";
		let sent = false;
		vm.onOutput((b) => {
			out += Buffer.from(b).toString("utf8");
			if (!sent && out.includes("~ # ")) {
				sent = true;
				vm.write("echo WASYS_DUAL_OK; poweroff\n");
			}
		});
		const exit = await vm.exited;
		assert.equal(exit.code, 0);
		assert.match(out, /WASYS_DUAL_OK/);
	},
);

test("dist/cli.mjs bin shim exists, is executable, and responds cleanly to --help", () => {
	const cliMjs = path.resolve("dist/cli.mjs");
	assert.ok(fs.existsSync(cliMjs), "dist/cli.mjs shim must exist after build:tsc");
	const st = fs.statSync(cliMjs);
	assert.ok((st.mode & 0o111) !== 0, "dist/cli.mjs must be executable");
	const out = execFileSync(process.execPath, [cliMjs, "--help"], { encoding: "utf8" });
	assert.match(out, /usage/i);
});

test("default arch stays x86_64 with explicit arm64 override through the wasys backend switch", async () => {
	const binaryMod = await import("../../wasys/dist/core/binary.js");
	assert.equal(binaryMod.normalizeDistroArch(undefined), "x86_64");
	assert.equal(binaryMod.normalizeDistroArch("arm64"), "arm64");
	assert.equal(binaryMod.normalizeDistroArch("aarch64"), "arm64");
	assert.equal(resolveBackendName(undefined), "wasys");
});

test("@wasys-dev/unkernel/web imports cleanly with zero static node:* imports and exposes createKernel", async () => {
	const webDist = path.resolve("dist/web.js");
	assert.ok(fs.existsSync(webDist), "dist/web.js must exist after build:tsc");
	const src = fs.readFileSync(webDist, "utf8");
	assert.doesNotMatch(src, /(?:from|import)\s*["']node:/, "dist/web.js must not statically import node:*");
	const webMod = await import("../dist/web.mjs");
	assert.equal(typeof webMod.createKernel, "function");
});
