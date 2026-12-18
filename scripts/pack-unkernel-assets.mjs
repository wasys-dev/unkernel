#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Stages the separate GPL-licensed `@wasys-dev/unkernel-assets` npm package in `dist-assets/`
// so the main `@wasys-dev/unkernel` JS SDK remains 100% pure MIT.

import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(rootDir, "dist-assets");
const dryRun = process.argv.includes("--dry-run");

const ASSETS = [
	{ kind: "unkernel-kernel", src: process.env.UNKERNEL_BUNDLE || "vendor/build/bundle/unkernel.wasm", name: "unkernel.wasm", license: "GPL-2.0-only" },
	{ kind: "virgl-js", src: path.join(process.env.UNKERNEL_GL || "vendor/build/gl-wasm", "virgl.mjs"), name: "virgl.mjs", license: "GPL-2.0-or-later" },
	{ kind: "virgl-wasm", src: path.join(process.env.UNKERNEL_GL || "vendor/build/gl-wasm", "virgl.wasm"), name: "virgl.wasm", license: "GPL-2.0-or-later" },
	{ kind: "naga-wasm", src: process.env.UNKERNEL_VK || "vendor/build/vk/kwvk-naga.wasm", name: "kwvk-naga.wasm", license: "GPL-2.0-or-later" },
];

const pkg = JSON.parse(await fsp.readFile(path.join(rootDir, "package.json"), "utf8"));
const manifest = {
	packageName: "@wasys-dev/unkernel-assets",
	version: pkg.version || "0.1.0",
	sourceRepo: "https://github.com/wasys-dev/unkernel",
	assets: {},
};

const found = [];
for (const item of ASSETS) {
	const full = path.resolve(rootDir, item.src);
	if (fs.existsSync(full) && fs.statSync(full).isFile()) {
		const buf = await fsp.readFile(full);
		const sha256 = createHash("sha256").update(buf).digest("hex");
		manifest.assets[item.kind] = {
			filename: item.name,
			bytes: buf.byteLength,
			sha256,
			license: item.license,
			packageSubpath: `dist/${item.name}`,
		};
		found.push({ ...item, full, bytes: buf.byteLength, sha256 });
	}
}

const assetPkgJson = {
	name: "@wasys-dev/unkernel-assets",
	version: pkg.version || "0.1.0",
	description: "GPL-licensed kernel, virgl, and kwvk-naga Wasm assets fetched on demand by @wasys-dev/unkernel",
	license: "GPL-2.0-only AND GPL-2.0-or-later",
	repository: {
		type: "git",
		url: "git+https://github.com/wasys-dev/unkernel.git",
	},
	exports: {
		"./manifest.json": "./dist/manifest.json",
		"./dist/*": "./dist/*",
	},
	files: ["dist", "LICENSE", "THIRD-PARTY.md"],
};

if (dryRun) {
	console.log(JSON.stringify({ dryRun: true, outDir, foundCount: found.length, manifest }, null, 2));
	process.exit(0);
}

await fsp.rm(outDir, { recursive: true, force: true });
await fsp.mkdir(path.join(outDir, "dist"), { recursive: true });
for (const doc of ["LICENSE", "THIRD-PARTY.md"]) {
	const src = path.join(rootDir, doc);
	if (fs.existsSync(src)) await fsp.copyFile(src, path.join(outDir, doc));
}
for (const item of found) {
	await fsp.copyFile(item.full, path.join(outDir, "dist", item.name));
}
await fsp.writeFile(path.join(outDir, "dist", "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
await fsp.writeFile(path.join(outDir, "package.json"), JSON.stringify(assetPkgJson, null, 2) + "\n");
console.log(`Staged @wasys-dev/unkernel-assets in ${outDir} (${found.length} binary asset(s))`);
