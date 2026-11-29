import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as K from "../src/color.ts";
import { makePainter } from "../src/paint.ts";
import { headSeg } from "../src/rules.ts";
import { beginTurn, GLYPH_INTERVAL, GLYPH_SEQUENCES, onStreamEvent, onToolExecution, resetRun, runLabels, spinnerHead } from "../src/spinner.ts";
import { S } from "../src/state.ts";

const bg: K.RGB = [250, 247, 242];
// ANSI-16/default foreground is terminal-defined. Model a readable light terminal;
// assert only SGR 39 is emitted, not a universal contrast guarantee for user palettes.
const defaultFg: K.RGB = [33, 33, 39];
function contrast(a: K.RGB): number {
 const lum = (c: K.RGB) => c.map(v => v / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
  .reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], 0);
 return (lum(bg) + .05) / (lum(a) + .05);
}
function decode256(n: number): K.RGB {
 if (n >= 232) return [8 + 10 * (n - 232), 8 + 10 * (n - 232), 8 + 10 * (n - 232)];
 assert.ok(n >= 16 && n < 232);
 const cube = [0, 95, 135, 175, 215, 255], x = n - 16;
 return [cube[Math.floor(x / 36)], cube[Math.floor(x / 6) % 6], cube[x % 6]];
}
function minimumContrast(text: string, mode: K.ColorMode): number {
 let rgb = defaultFg, min = Infinity;
 for (const c of text.split(/(\x1b\[[\d;]+m)/)) {
  if (c.startsWith("\x1b[")) {
   if (mode === "16") assert.equal(c, K.RESET_FG, "light ANSI-16 must use terminal foreground");
   if (c.startsWith("\x1b[38;2;")) rgb = c.slice(7, -1).split(";").map(Number) as K.RGB;
   else if (c.startsWith("\x1b[38;5;")) rgb = decode256(Number(c.slice(7, -1)));
   else { assert.equal(c, K.RESET_FG); rgb = defaultFg; }
  } else for (const glyph of c) if (glyph.trim()) min = Math.min(min, contrast(rgb));
 }
 return min;
}
function times(): number[] {
 // Whole 2s cycle at 5ms intervals plus exact highlight peak at each character column.
 return [...Array.from({ length: 401 }, (_, i) => i * 5),
  ...S.run.colStart.map(col => (col + 5) / (S.run.textCols - 1 + 10) * 2000)];
}
afterEach(() => K.applyTheme(K.BG));

for (const mode of ["truecolor", "256", "16"] as const) {
 test(`${mode}: every light spinner glyph, peak, arrow and token label remains readable`, t => {
  K.applyTheme(K.BG);
  const p = makePainter(mode);
  resetRun(S.run, "Crunching", 0);
  S.run.shownLen = 216;
  // Populate the same renderer under dark appearance before switching it live.
  spinnerHead(S.run, 50, p, true);
  K.applyTheme(bg);
  let min = Infinity;
  for (const phase of ["requesting", "thinking", "responding", "tools"] as const) {
   S.run.phase = phase;
   for (const offset of times()) {
    const now = offset + (phase === "thinking" ? 3000 : 0);
    const head = spinnerHead(S.run, now, p, true);
    const text = headSeg(160, head, p)!.text;
    assert.ok(text.includes(`${phase === "requesting" ? "↑" : "↓"} 54 tok`));
    min = Math.min(min, minimumContrast(text, mode));
   }
  }
  t.diagnostic(`minimum sampled contrast ${min.toFixed(3)}:1${mode === "16" ? " (configured default foreground fixture)" : ""}`);
  assert.ok(min >= 4.5, `minimum shimmer contrast ${min.toFixed(3)}:1`);
 });
}

test("a tool turn preserves the count, waits for all tool IDs and resets the request phase", () => {
 const run = { ...S.run };
 resetRun(run, "Crunching", 0);
 assert.equal(runLabels(run, 8000)[0].text, "waiting");
 onStreamEvent(run, { type: "thinking_delta", delta: "a".repeat(216) }, 8100);
 run.shownLen = run.responseLen;
 const p = makePainter("truecolor");
 const thinking = (now: number) => spinnerHead(run, now, p, true).labels[0];
 assert.equal(thinking(11099).color, undefined);
 assert.notDeepEqual(thinking(11100).color, thinking(12100).color);
 onStreamEvent(run, { type: "text_start" }, 12100);
 assert.equal(runLabels(run, 12101)[0].text, "thought for 4s");
 assert.ok(!runLabels(run, 15600).some(label => label.id === "state"));
 onStreamEvent(run, { type: "toolcall_start" }, 15600);
 assert.equal(run.phase, "tool-input");
 onToolExecution(run, "a", true, 15700);
 onToolExecution(run, "a", true, 15710);
 onToolExecution(run, "b", true, 15800);
 onToolExecution(run, "other", false, 15820);
 onToolExecution(run, "a", false, 15830);
 assert.equal(runLabels(run, 24500)[0].text, "running tools");
 const animated = (now: number) => spinnerHead(run, now, p, true).verb;
 assert.notEqual(animated(15700), animated(16700));
 const still = (now: number) => spinnerHead(run, now, p, false);
 assert.equal(still(15700).verb, still(16700).verb);
 assert.equal(still(15700).glyph, still(16700).glyph);
 onToolExecution(run, "b", false, 24510);
 assert.equal(run.phase, "responding");
 beginTurn(run, 24520);
 assert.deepEqual(runLabels(run, 24520).map(label => label.text), ["24s", "↑ 54 tok"]);
});

test("request and response sweep in opposite directions at the same phase offsets", () => {
 const run = { ...S.run };
 resetRun(run, "Crunching", 0);
 const p = makePainter("truecolor");
 const request = spinnerHead(run, 700, p, true).verb;
 onStreamEvent(run, { type: "text_start" }, 2000);
 assert.equal(spinnerHead(run, 3300, p, true).verb, request);
 assert.notEqual(spinnerHead(run, 2700, p, true).verb, request);
 const narrow = headSeg(12, spinnerHead(run, 3300, p, false), p)!;
 assert.equal(narrow.width, 3);
 assert.equal(narrow.text.replace(/\x1b\[[\d;]+m/g, ""), " ✻ ");
});

test("spinner variants stay one column wide and loop on the existing glyph cadence", () => {
 const run = { ...S.run };
 const p = makePainter("truecolor");
 const unpaint = (text: string) => text.replace(/\x1b\[[\d;]+m/g, "");
 for (const frames of GLYPH_SEQUENCES) {
  resetRun(run, "Crunching", 0, frames);
  const glyph = (now: number) => spinnerHead(run, now, p, true).glyph;
  for (const [i, frame] of frames.entries()) {
   assert.equal(visibleWidth(glyph(i * GLYPH_INTERVAL)), 1);
   assert.equal(unpaint(glyph(i * GLYPH_INTERVAL)), frame);
  }
  beginTurn(run, 150);
  assert.equal(unpaint(glyph(frames.length * GLYPH_INTERVAL)), frames[0]);
  assert.equal(unpaint(spinnerHead(run, GLYPH_INTERVAL, p, false).glyph), "✻");
 }
});

test("shimmer dark → light → dark restores every sampled dark frame exactly", () => {
 K.applyTheme(K.BG);
 const p = makePainter("truecolor");
 resetRun(S.run, "Crunching", 0); S.run.shownLen = 216;
 const stamps = times();
 const render = () => stamps.map(now => headSeg(160, spinnerHead(S.run, now, p, true), p)!.text);
 const dark = render();
 K.applyTheme(bg);
 const light = render();
 assert.notDeepEqual(light, dark);
 assert.ok(light.every(text => minimumContrast(text, "truecolor") >= 4.5));
 K.applyTheme(K.BG);
 assert.deepEqual(render(), dark);
});
