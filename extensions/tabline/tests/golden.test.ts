/**
 * Look-preservation test: tests/harness.ts drives index.ts through fixed scenarios in every
 * colour mode; output must match tests/golden/<mode>.json byte for byte. To regenerate
 * snapshots after an intentional output change, run from extensions/tabline:
 *   for m in motion truecolor 256 16 none; do TABLINE_THEME=dark node tests/harness.ts index.ts "$m" "tests/golden/$m.json"; done
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

for (const mode of ["motion", "truecolor", "256", "16", "none"]) {
	test(`golden: ${mode}`, () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tabline-golden-"));
		const out = path.join(dir, `${mode}.json`);
		execFileSync(process.execPath, [path.join(here, "harness.ts"), path.join(here, "..", "index.ts"), mode, out], { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, TABLINE_THEME: "dark" } });
		const got = JSON.parse(fs.readFileSync(out, "utf8")) as { step: string; value: unknown }[];
		fs.rmSync(dir, { recursive: true, force: true });
		const want = JSON.parse(fs.readFileSync(path.join(here, "golden", `${mode}.json`), "utf8")) as typeof got;
		assert.deepEqual(got.map((r) => r.step), want.map((r) => r.step));
		for (let i = 0; i < want.length; i++) assert.deepEqual(got[i].value, want[i].value, want[i].step);
	});
}
