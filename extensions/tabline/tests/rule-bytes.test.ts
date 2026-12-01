/**
 * The renderer rewrites a whole row when any cell in it changes, and the top rule changes on every
 * animation frame, so its byte size is a per-frame cost (measured: 2 KB x 18 fps = 36 KB/s before banding).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import * as K from "../src/color.ts";
import { makePainter } from "../src/paint.ts";
import { topRule } from "../src/rules.ts";
import { activityHead } from "../src/spinner.ts";

const delta = (a: K.RGB, b: K.RGB) => {
	const x = K.srgbToOklab(a), y = K.srgbToOklab(b);
	return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
};
const backgrounds: [string, K.RGB][] = [["dark", K.BG], ["light", [250, 247, 242]]];

test("the banded fade keeps its endpoints, only moves away from the base, and stays smooth", () => {
	for (const [name, bg] of backgrounds) for (const hue of [0, 2, 4]) for (const W of [40, 80, 140, 200]) {
		const base = K.tabColor(hue, true).rgb;
		const bands = K.fadeBands(base, bg);
		const colors = Array.from({ length: W }, (_, i) => K.ruleColorAt(i, W, base, bg, bands));
		const label = `${name} hue ${hue} width ${W}`;
		assert.deepEqual(colors[0], base, label);
		assert.deepEqual(colors[W - 1], K.mixOklab(base, bg, K.FADE_END_MIX), `${label}: last column lands on the full fade`);
		let previous = 0;
		for (let i = 1; i < W; i++) {
			const away = delta(base, colors[i]);
			assert.ok(away >= previous - 1e-9, `${label}: column ${i} moved back toward the base`);
			// On a narrow rule the smooth curve already jumps more than a band per column; banding must
			// never add more than one band to what the per-column fade did.
			const smooth = delta(K.ruleColorAt(i - 1, W, base, bg, 1e6), K.ruleColorAt(i, W, base, bg, 1e6));
			assert.ok(delta(colors[i - 1], colors[i]) <= Math.max(K.FADE_BAND_DELTA * 1.2, smooth + K.FADE_BAND_DELTA * 1.2), `${label}: step at column ${i} is visible`);
			if (W >= 140) assert.ok(delta(colors[i - 1], colors[i]) <= K.FADE_BAND_DELTA * 1.2, `${label}: step at column ${i} exceeds one band`);
			previous = away;
		}
		assert.ok(new Set(colors.map(c => c.join())).size <= bands + 1, `${label}: at most one color per band`);
	}
});

test("a running top rule stays near half its old size in truecolor and small in 256 colors", () => {
	const p = makePainter("truecolor");
	const head = activityHead({ kind: "tool-input", text: "running tools" }, 700, p, true);
	for (const [name, bg] of backgrounds) {
		const line = topRule({ width: 140, hidden: 0, base: K.tabColor(2, true), bg, p }, head);
		const escapes = line.match(/\x1b\[[0-9;]*m/g) ?? [];
		assert.ok(Buffer.byteLength(line) <= 1100, `${name}: ${Buffer.byteLength(line)} bytes (was 1992 before banding)`);
		assert.ok(escapes.length <= 45, `${name}: ${escapes.length} escape sequences (was 93)`);
	}
	const p256 = makePainter("256");
	const head256 = activityHead({ kind: "tool-input", text: "running tools" }, 700, p256, true);
	const line256 = topRule({ width: 140, hidden: 0, base: K.tabColor(2, true), bg: K.BG, p: p256 }, head256);
	assert.ok(Buffer.byteLength(line256) <= 560, `256 colors: ${Buffer.byteLength(line256)} bytes`);
});
