import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as K from "../src/color.ts";
import { renderTop } from "../src/editor.ts";
import { makePainter, term } from "../src/paint.ts";
import { headSeg } from "../src/rules.ts";
import { ACTIVITY_ANIMATIONS, activityHead, beginTurn, endTool, finishResponse, onStreamEvent, resetRun, runLabels, setWaitingForUser, spinnerHead, startRun, startTool, stopRun, type ActivityKind } from "../src/spinner.ts";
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
const times = Array.from({ length: 301 }, (_, i) => i * 5); // whole 1.5s shimmer cycle
const unpaint = (text: string) => text.replace(/\x1b\[[\d;]+m/g, "");
afterEach(() => K.applyTheme(K.BG));

for (const mode of ["truecolor", "256", "16"] as const) {
 test(`${mode}: every light spinner glyph, peak, arrow and token label remains readable`, t => {
  K.applyTheme(K.BG);
  const p = makePainter(mode);
  resetRun(S.run, 0);
  S.run.shownLen = 216;
  // Populate the same renderer under dark appearance before switching it live.
  spinnerHead(S.run, 50, p, true);
  K.applyTheme(bg);
  let min = Infinity;
  for (const phase of ["requesting", "thinking", "responding", "tools"] as const) {
   S.run.phase = phase;
   for (const offset of times) {
    const head = spinnerHead(S.run, offset, p, true);
    const text = headSeg(160, head, p)!.text;
    assert.ok(text.includes(`${phase === "requesting" ? "↑" : "↓"} 54 tok`));
    min = Math.min(min, minimumContrast(text, mode));
   }
  }
  t.diagnostic(`minimum sampled contrast ${min.toFixed(3)}:1${mode === "16" ? " (configured default foreground fixture)" : ""}`);
  assert.ok(min >= 4.5, `minimum spinner contrast ${min.toFixed(3)}:1`);
 });
}

test("a tool turn preserves the count, waits for all tool IDs and resets the request phase", () => {
 const run = { ...S.run };
 resetRun(run, 0);
 beginTurn(run, 0);
 onStreamEvent(run, { type: "thinking_start" }, 100);
 onStreamEvent(run, { type: "thinking_delta", delta: "" }, 500);
 assert.equal(runLabels(run, 500)[0].text, "waiting for response");
 onStreamEvent(run, { type: "thinking_delta", delta: "a".repeat(216) }, 8100);
 run.shownLen = run.responseLen;
 onStreamEvent(run, { type: "thinking_end" }, 12100);
 assert.equal(runLabels(run, 12100)[0].text, "working");
 onStreamEvent(run, { type: "text_start" }, 12101);
 assert.deepEqual(runLabels(run, 12101).slice(0, 2).map(label => label.text), ["responding", "thought for 4s"]);
 assert.ok(!runLabels(run, 15600).some(label => label.id === "thought"));
 onStreamEvent(run, { type: "toolcall_start" }, 15600);
 assert.equal(runLabels(run, 15600)[0].text, "preparing tool");
 startTool(run, { type: "tool_execution_start", toolCallId: "a", toolName: "codemode", args: {} }, 15700);
 startTool(run, { type: "tool_execution_start", toolCallId: "b", toolName: "read", args: { path: "src/app.ts" }, parentToolCallId: "a" }, 15800);
 endTool(run, "other", 15820);
 assert.equal(runLabels(run, 15830)[0].text, "reading app.ts");
 assert.equal(unpaint(spinnerHead(run, 15830, makePainter("none"), false).glyph), "◉");
 endTool(run, "b", 15830);
 assert.equal(runLabels(run, 24500)[0].text, "running script");
 assert.equal(unpaint(spinnerHead(run, 24500, makePainter("none"), false).glyph), "|");
 endTool(run, "a", 24510);
 assert.equal(runLabels(run, 24510)[0].text, "working");
 beginTurn(run, 24520);
 assert.deepEqual(runLabels(run, 24520).map(label => label.text), ["waiting for response", "24s", "↑ 54 tok"]);
 onStreamEvent(run, { type: "thinking_delta", delta: "x" }, 24530);
 finishResponse(run, 24540); // failed or aborted streams can omit thinking_end
 assert.equal(runLabels(run, 24540)[0].text, "working");
});

test("a blocking prompt stops repainting after 30 seconds and resumes the active run when closed", t => {
 const originalMotion = term.motion;
 let now = 0, renders = 0;
 let tick: (() => void) | undefined;
 const timer = { unref() {} };
 t.mock.method(performance, "now", () => now);
 t.mock.method(globalThis, "setInterval", (fn: () => void) => {
  assert.equal(tick, undefined, "the run and prompt share one interval");
  tick = fn;
  return timer;
 });
 t.mock.method(globalThis, "clearInterval", (handle: unknown) => {
  assert.equal(handle, timer);
  tick = undefined;
 });
 const top = () => renderTop(80, 0, () => "fallback");
 stopRun();
 S.tui = { requestRender() { renders++; } };
 try {
  term.motion = true;
  startRun({});
  setWaitingForUser(true);
  const before = renders;
  now = 29_999;
  tick?.();
  assert.ok(tick);
  assert.equal(renders, before + 1);
  now = 30_000;
  tick?.();
  assert.equal(tick, undefined);
  assert.equal(renders, before + 2, "one final render switches to the static label");
  assert.ok(S.run.active);
  const still = top();
  assert.match(unpaint(still), /◍ waiting for you/u);
  now += 1_234;
  assert.equal(top(), still);
  setWaitingForUser(true);
  assert.equal(tick, undefined, "the same prompt keeps its original deadline");
  setWaitingForUser(false);
  assert.ok(tick);
  assert.match(unpaint(top()), /working/u);

  term.motion = false;
  setWaitingForUser(true);
  assert.equal(tick, undefined);
  assert.match(unpaint(top()), /◍ waiting for you/u);
  setWaitingForUser(false);
  assert.ok(tick);

  stopRun();
  term.motion = true;
  setWaitingForUser(true);
  assert.ok(tick, "a new idle prompt animates again");
  now += 30_000;
  tick?.();
  assert.equal(tick, undefined);
  setWaitingForUser(false);
  assert.equal(tick, undefined, "closing a prompt while idle leaves no interval");
 } finally {
  stopRun();
  setWaitingForUser(false);
  term.motion = originalMotion;
  S.tui = undefined;
 }
});

test("the glyph animates while the border text shows only the current activity and metrics", () => {
 const run = { ...S.run };
 resetRun(run, 0);
 const p = makePainter("truecolor");
 beginTurn(run, 0);
 const frame = (now: number, motion: boolean) => spinnerHead(run, now, p, motion);
 const text = (now: number) => unpaint(headSeg(80, frame(now, true), p)!.text);
 assert.equal(text(0), " ⠋ waiting for response ");
 assert.notEqual(frame(0, true).glyph, frame(120, true).glyph);
 assert.equal(frame(0, false).glyph, frame(120, false).glyph);
 onStreamEvent(run, { type: "text_start" }, 300);
 assert.equal(text(360), " ▏ responding ");
});

test("activity icon families loop in one column and have distinct static glyphs", () => {
 const p = makePainter("truecolor");
 const stills = new Set<string>();
 for (const kind of Object.keys(ACTIVITY_ANIMATIONS) as ActivityKind[]) {
  const { frames, interval, still } = ACTIVITY_ANIMATIONS[kind];
  const glyph = (now: number, motion = true) => unpaint(activityHead({ kind, text: kind }, now, p, motion).glyph);
  for (const [i, frame] of frames.entries()) {
   assert.equal(visibleWidth(frame), 1);
   assert.equal(glyph(i * interval), frame);
  }
  assert.equal(glyph(frames.length * interval), frames[0]);
  assert.equal(glyph(interval, false), still);
  assert.equal(visibleWidth(still), 1);
  stills.add(still);
 }
 assert.equal(stills.size, Object.keys(ACTIVITY_ANIMATIONS).length);
});

test("the light shimmer is visible by the second tick and remains readable at its peak", () => {
 K.applyUniversal(true);
 const p = makePainter("truecolor");
 const label = { kind: "tool-input", text: "preparing tool" } as const;
 const base = K.srgbToOklab(K.TOKEN.brand.rgb)[0];
 const lightness = (elapsed: number) => {
  const text = activityHead(label, elapsed, p, true).labels[0].painted!;
  return [...text.matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g)].map(([, r, g, b]) => K.srgbToOklab([+r, +g, +b])[0]);
 };
 assert.ok(lightness(110)[0] - base >= 0.075);
 let peak = 0;
 for (const elapsed of times) {
  peak = Math.max(peak, ...lightness(elapsed));
  assert.ok(minimumContrast(activityHead(label, elapsed, p, true).labels[0].painted!, "truecolor") >= 4.5);
 }
 assert.ok(peak - base >= 0.17);
});

test("the shimmer moves left to right across the activity without changing label width", () => {
 const p = makePainter("truecolor");
 const text = "reading 👩🏽‍💻e\u0301.ts";
 const frame = (now: number, motion = true) => activityHead({ kind: "reading", text }, now, p, motion).labels[0].painted!;
 const base = p.seq("brand");
 assert.ok(frame(500).startsWith(base) === false);
 assert.ok(frame(1250).startsWith(base));
 assert.notEqual(frame(500), frame(1250));
 for (const painted of [frame(500), frame(1250)]) {
  assert.equal(unpaint(painted), text);
  assert.equal(visibleWidth(painted), visibleWidth(text));
  assert.ok(painted.includes("👩🏽‍💻e\u0301") || (painted.includes("👩🏽‍💻") && painted.includes("e\u0301")), "graphemes stay together");
 }
 assert.equal(frame(500, false), frame(1250, false));
});

test("spinner dark → light → dark restores every sampled dark frame exactly", () => {
 K.applyTheme(K.BG);
 const p = makePainter("truecolor");
 resetRun(S.run, 0); S.run.shownLen = 216;
 const render = () => times.map(now => headSeg(160, spinnerHead(S.run, now, p, true), p)!.text);
 const dark = render();
 K.applyTheme(bg);
 const light = render();
 assert.notDeepEqual(light, dark);
 assert.ok(light.every(text => minimumContrast(text, "truecolor") >= 4.5));
 K.applyTheme(K.BG);
 assert.deepEqual(render(), dark);
});
