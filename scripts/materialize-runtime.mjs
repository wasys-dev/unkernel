// SPDX-License-Identifier: MIT
// Build input only. Never resolve siblings or download code at VM startup.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const pins = JSON.parse(await readFile(new URL("./runtime-lock.json", import.meta.url), "utf8"));

async function source(repo, name) {
	const { commit, directory, files } = pins[repo];
	const local = process.env[repo.toUpperCase() + "_RUNTIME_DIR"];
	const matches = bytes => createHash("sha256").update(bytes).digest("hex") === files[name];
	if (!local) {
		const cached = await readFile(path.join(root, "js/trackb", name)).catch(() => null);
		if (cached && matches(cached)) return cached;
	}
	let bytes;
	if (local) {
		bytes = await readFile(path.join(local, name));
	} else {
		const raw = `https://raw.githubusercontent.com/wasys-dev/${repo}/${commit}/${directory}/${name}`;
		const api = `https://api.github.com/repos/wasys-dev/${repo}/contents/${directory}/${name}?ref=${commit}`;
		for (const url of [raw, api]) {
			try {
				const response = await fetch(url, {
					headers: { Accept: "application/vnd.github.raw+json" },
					signal: AbortSignal.timeout(30000),
				});
				if (!response.ok) throw Error(`Cannot fetch ${url}: HTTP ${response.status}`);
				bytes = Buffer.from(await response.arrayBuffer());
				break;
			} catch (error) {
				if (url === api) throw error;
			}
		}
	}
	if (!matches(bytes)) throw Error(`Runtime digest mismatch: ${repo}/${name} at ${commit}`);
	return bytes;
}

export async function materializeRuntime(outputs = ["js"]) {
	// Verify the entire set before writing, including offline build inputs.
	const files = await Promise.all(Object.keys(pins).flatMap(repo =>
		Object.keys(pins[repo].files).map(async name => [name, await source(repo, name)])));
	for (const output of outputs) {
		const dir = path.join(root, output, "trackb");
		await mkdir(dir, { recursive: true });
		for (const [name, bytes] of files) await writeFile(path.join(dir, name), bytes);
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	await materializeRuntime();
}
