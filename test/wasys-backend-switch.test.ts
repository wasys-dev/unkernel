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

	const requested: string[] = [];
	await assert.rejects(createKernel({
		assets: { fetch: async (url) => {
			requested.push(String(url));
			return new Response(null, { status: 404 });
		} },
	}), (err: unknown) => err instanceof AssetError && err.code === "download");
	const base = "https://github.com/wasys-dev/wasys/releases/download/v0.1.0/";
	assert.deepEqual(requested.sort(), ["compiler.wasm", "initramfs-alpine-rc.cpio", "kernel32.wasm"].map(f => base + f));
	assert.equal(getBackend("wasys"), undefined);
	assert.ok(getCoreRegistry().backends.has("unkernel"));
});

test("node and web launchers retain their own boot functions", async () => {
	const { createKernelWithWasysSwitch } = await import("../js/core/wasys-backend.ts");
	const opts = {arch: "arm64" as const};
	for (const platform of ["web", "node"] as const) {
		assert.equal(await createKernelWithWasysSwitch(async () => platform, opts, platform, () => true), platform);
	}
});

test("backend: 'unkernel' resolves unkernel.wasm via AssetResolver (offline block & custom baseUrl)", async () => {
	await assert.rejects(
		() =>
			createKernel({
				backend: "unkernel",
				arch: "arm64",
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
				arch: "arm64",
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

const REAL_UNKERNEL_WASM = process.env.UNKERNEL_ARM64_WASM ?? "";
test(
	"live boot smoke test: @wasys-dev/unkernel backend:'unkernel' boots real unkernel.wasm via on-demand asset path",
	{ skip: !fs.existsSync(REAL_UNKERNEL_WASM) },
	async () => {
		const vm = await createKernel({
			backend: "unkernel",
			arch: "arm64",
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

test("x86_64 disabled network access respects allowRemote", async () => {
	let requests = 0;
	await assert.rejects(createKernel({ assets: {
		allowRemote: false,
		fetch: async () => { ++requests; return new Response(); },
	} }), (err: unknown) => err instanceof AssetError && err.code === "offline");
	assert.equal(requests, 0);
});

test("@wasys-dev/unkernel/web imports cleanly with zero static node:* imports and exposes createKernel", async () => {
	const webDist = path.resolve("dist/web.js");
	assert.ok(fs.existsSync(webDist), "dist/web.js must exist after build:tsc");
	const src = fs.readFileSync(webDist, "utf8");
	assert.doesNotMatch(src, /(?:from|import)\s*["']node:/, "dist/web.js must not statically import node:*");
	const webMod = await import("../dist/web.mjs");
	assert.equal(typeof webMod.createKernel, "function");
});

test("snapshot imports distinguish required fetches and speculative branch requests", async () => {
	const { createSnapshotImports } = await import("../js/trackb/snapshot-compiler.mjs");
	const memory = new WebAssembly.Memory({ initial: 2 });
	const ram = new Uint8Array(memory.buffer);
	const pc = 0x400000n;
	const target = pc + 8192n;
	let staged = false;
	let fail = false;
	let clears = 0;
	const bridge = createSnapshotImports({
		stageBranchPage(base: bigint, page: Uint8Array) {
			assert.equal(base, target);
			assert.equal(page.byteLength, 4096);
			assert.equal(page[0], 42);
			staged = true;
		},
		clearBranchPage() {
			staged = false;
			++clears;
		},
		compile(addr: bigint, bytes: Uint8Array, count: number, pages: number, options: { branchPage: boolean }) {
			assert.equal(pages, 2);
			if (count === 1) {
				assert.equal(options.branchPage, false);
				return { needPage: addr + BigInt(bytes.length) };
			}
			if (options.branchPage && !staged) return { needBranchPage: target };
			if (fail) throw Error("test compile failure");
			return { block: new Uint8Array(24), telemetry: { decoded: staged ? 3 : 1 } };
		},
	}, () => memory);
	// These offsets are passed as i64 even for the memory32 kernel.
	const first = () => bridge.compile_snapshot(pc, 0n, 4096, 9000n, 16384n, 128, 64);
	const retry = (base: bigint, flags: number, cap = 128) =>
		bridge.compile_snapshot_2page(pc, 0n, 4096, base, 4096n, 4096, 9000n, 16384n, cap, 64, flags);
	ram[4096] = 42;
	assert.equal(first(), 5);
	assert.equal(bridge.get_requested_branch_page(), target);
	assert.equal(bridge.get_requested_branch_page(), 0n);
	assert.equal(retry(target + 1n, 0x01000000), 0);
	assert.equal(retry(target, 0x01000000, 1), 0);
	assert.equal(staged, false);
	assert.equal(retry(target, 0x01000000), 24);
	assert.equal(new DataView(memory.buffer).getUint32(9000, true), 3);
	assert.equal(staged, false);
	assert.equal(retry(0n, 0), 24);
	assert.equal(new DataView(memory.buffer).getUint32(9000, true), 1);
	fail = true;
	assert.throws(() => retry(target, 0x01000000), /test compile failure/);
	assert.equal(clears, 3);
	assert.equal(staged, false);
	assert.equal(bridge.compile_snapshot(pc + 4095n, 0n, 1, 9000n, 16384n, 128, 1), -1);
	assert.equal(bridge.get_requested_branch_page(), 0n);
});
