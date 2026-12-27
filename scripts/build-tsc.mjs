// SPDX-License-Identifier: MIT
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsc = path.join(root, "node_modules/.bin/tsc");

execFileSync(tsc, ["-p", "tsconfig.build.json"], { cwd: root, stdio: "inherit" });

const wrappers = [
	["dist/node.mjs", "./node.js", "dist/node.d.mts", "./node.d.ts"],
	["dist/web.mjs", "./web.js", "dist/web.d.mts", "./web.d.ts"],
	["dist/core/index.mjs", "./index.js", "dist/core/index.d.mts", "./index.d.ts"],
	["dist/core-internals.mjs", "./core-internals.js", "dist/core-internals.d.mts", "./core-internals.d.ts"],
	["dist/tailscale-internals.mjs", "./tailscale-internals.js", "dist/tailscale-internals.d.mts", "./tailscale-internals.d.ts"],
	["dist/node-internals.mjs", "./node-internals.js", "dist/node-internals.d.mts", "./node-internals.d.ts"],
	["dist/web-internals.mjs", "./web-internals.js", "dist/web-internals.d.mts", "./web-internals.d.ts"],
];

for (const [mjs, jsTarget, dmts, dtsTarget] of wrappers) {
	fs.writeFileSync(path.join(root, mjs), `export * from "${jsTarget}";\n`);
	fs.writeFileSync(path.join(root, dmts), `export * from "${jsTarget}";\n`);
}

// These MIT host modules are JavaScript sources and are not emitted by tsc.
fs.cpSync(path.join(root, "js/trackb"), path.join(root, "dist/trackb"), { recursive: true });

// Executable bin shim matching package.json "bin": { "unkernel": "./dist/cli.mjs" }.
const cliShim = path.join(root, "dist/cli.mjs");
fs.writeFileSync(cliShim, "#!/usr/bin/env node\nimport \"./cli.js\";\n");
fs.chmodSync(cliShim, 0o755);
