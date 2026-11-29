/**
 * Working spinner: run lifecycle, the single run timer, and the per-frame head
 * (glyph + shimmered verb + labels) that rules.ts embeds into the top rule.
 * Shimmer derived from pi-claude-shimmer 1.0.7 (MIT, ouzhenkun — see LICENSE).
 *
 * Cost: exactly one setInterval while a run is active (55ms with motion, else 120ms);
 * none otherwise. pi's own loader is hidden (setWorkingIndicator({frames: []})) so its
 * timer stops too.
 */

import { visibleWidth } from "@earendil-works/pi-tui";
import * as K from "./color.ts";
import { wave } from "./animate.ts";
import { fmtDur, kfmt } from "./format.ts";
import { paint, term, type Painter } from "./paint.ts";
import { redraw, S, type RunPhase, type RunState } from "./state.ts";

export const VERBS = [
	"Scampering", "Brewing", "Crafting", "Pondering", "Tinkering", "Analyzing", "Architecting", "Assembling", "Baking", "Balancing",
	"Beavering", "Blueprinting", "Boiling", "Braiding", "Buffing", "Building", "Calculating", "Cerebrating", "Chiseling", "Churning",
	"Clinking", "Cobbling", "Cogitating", "Composing", "Computing", "Concocting", "Conjuring", "Cooking", "Crunching", "Deciphering",
	"Distilling", "Discombobulating", "Doodling", "Elucidating", "Fermenting", "Fiddling", "Finagling", "Flibbertigibbeting", "Fluttering",
	"Foraging", "Forging", "Frolicking", "Frosting", "Gallivanting", "Generating", "Glimmering", "Hatching", "Herding", "Humming",
	"Ideating", "Incubating", "Juggling", "Kneading", "Laminating", "Marbling", "Muddling", "Mulling", "Musing", "Noodling",
	"Percolating", "Pickling", "Pinwheeling", "Puzzling", "Quilting", "Ricocheting", "Ruminating", "Scooting", "Scribbling", "Sifting",
	"Simmering", "Sketching", "Spelunking", "Spinning", "Synthesizing", "Untangling", "Wandering", "Whirring", "Wibbling", "Whittling",
	"Wrangling", "Zigzagging",
];
export const DONE = ["Baked", "Brewed", "Churned", "Cogitated", "Cooked", "Crunched", "Percolated", "Pondered", "Sautéed", "Scampered", "Tinkered", "Worked"];
export const QUIPS = ["Fresh out of the oven.", "Nailed it. Probably.", "Tea break earned.", "Another one for the books.", "No bugs were harmed.", "That went smoothly.", "Stretch your legs!", "Ready for the next quest."];
/**
 * Claude Code's working indicator ladder: six dingbats of growing ink, ping-ponged into a
 * 12-frame breath (Spinner/utils.ts builds the same string with forward + reverse). The third
 * slot is the one glyph upstream swaps per platform and per release: ✱ after the width fix,
 * ✳ in releases up to 2.1.143, * on non-darwin and older builds.
 */
const breath = (third: string) => ["·", "✢", third, "✶", "✻", "✽", "✽", "✻", "✶", third, "✢", "·"];
export const GLYPH_SEQUENCES = [breath("✱"), breath("✳"), breath("*")];

export const GLYPH_INTERVAL = 120;
const SHIMMER_PERIOD = 2000;
const SIGMA = 2.5;
const THINKING_GLOW_DELAY = 3000;
const THOUGHT_DURATION = 3500;
const WAITING_DELAY = 8000;
export const FRAME_MS = term.motion ? 55 : GLYPH_INTERVAL; // ~18fps

const pick = <X,>(a: X[]) => a[Math.floor(Math.random() * a.length)];
// Like Painter's escapes, shimmer endpoints follow the palette revision. Convert
// only on the first animated frame after a theme change, never per glyph/frame.
let shimmerRevision = -1;
let brandLab: K.Lab, highlightLab: K.Lab, labelLab: K.Lab, secondaryLab: K.Lab;

let runTimer: ReturnType<typeof setInterval> | undefined;
let indicatorUi: any;

/** Reset `run` for a new run with the given verb (pure; exported for tests). */
export function resetRun(run: RunState, verb: string, now: number, glyphFrames: readonly string[] = GLYPH_SEQUENCES[0]): void {
	run.active = true;
	run.glyphFrames = glyphFrames;
	run.verb = verb;
	run.text = verb + "…";
	run.colStart = [];
	let c = 0;
	for (const ch of run.text) { run.colStart.push(c); c += Math.max(1, visibleWidth(ch)); }
	run.textCols = c;
	run.start = now;
	run.activeTools = new Set();
	beginTurn(run, now);
	run.responseLen = 0; run.shownLen = 0; run.out = 0;
}

/** Ease shown characters toward received ones: ≥3 chars or 12% of the gap per frame. */
export function easeShown(run: RunState): void {
	const gap = run.responseLen - run.shownLen;
	if (gap > 0) run.shownLen += Math.min(gap, Math.max(3, Math.ceil(gap * 0.12)));
}

export function startRun(ui: any): void {
	if (S.run.active) return;
	resetRun(S.run, pick(VERBS), Date.now(), pick(GLYPH_SEQUENCES));
	indicatorUi = ui;
	ui?.setWorkingIndicator?.({ frames: [] }); // we draw the spinner; stops pi's loader timer
	runTimer = setInterval(() => { easeShown(S.run); redraw(); }, FRAME_MS);
	runTimer.unref?.();
	redraw();
}

export function stopRun(): void {
	if (runTimer) clearInterval(runTimer);
	runTimer = undefined;
	S.run.active = false;
	try { indicatorUi?.setWorkingIndicator?.(); } catch {}
	indicatorUi = undefined;
}

export function beginTurn(run: RunState, now: number): void {
	run.activeTools.clear();
	run.thought = undefined;
	run.phase = "requesting";
	run.phaseStartedAt = now;
}

function setPhase(run: RunState, phase: RunPhase, now: number): void {
	if (run.phase === phase) return;
	if (run.phase === "thinking") {
		const duration = now - run.phaseStartedAt;
		if (duration >= THINKING_GLOW_DELAY) run.thought = { duration, endedAt: now };
	} else if (phase === "thinking") run.thought = undefined;
	run.phase = phase;
	run.phaseStartedAt = now;
}

/** Tool IDs keep the tool animation active until every overlapping call has finished. */
export function onToolExecution(run: RunState, id: string, running: boolean, now: number): void {
	if (running) {
		run.activeTools.add(id);
		setPhase(run, "tools", now);
	} else if (run.activeTools.delete(id) && run.activeTools.size === 0) {
		setPhase(run, "responding", now);
	}
}

export function onStreamEvent(run: RunState, evt: { type?: string; delta?: unknown }, now: number): void {
	if (!evt) return;
	const type = evt.type;
	if ((type === "thinking_delta" || type === "text_delta" || type === "toolcall_delta") && typeof evt.delta === "string") {
		run.responseLen += evt.delta.length;
	}
	if (run.activeTools.size) return;
	switch (type) {
		case "thinking_start":
		case "thinking_delta": setPhase(run, "thinking", now); break;
		case "thinking_end":
		case "text_start":
		case "text_delta": setPhase(run, "responding", now); break;
		case "toolcall_start":
		case "toolcall_delta": setPhase(run, "tool-input", now); break;
	}
}

/** Visible spinner and optional state, duration, and token labels. */
export interface SpinnerHead {
	glyph: string;
	verb: string;
	/** Visible columns of `verb` (escapes excluded). */
	verbCols: number;
	labels: { id: "state" | "elapsed" | "tokens"; text: string; color?: K.C }[];
}

/** Uncolored labels for a run at `now` (pure). Tokens ≈ shown chars / 4. */
export function runLabels(run: RunState, now: number): SpinnerHead["labels"] {
	const labels: SpinnerHead["labels"] = [];
	const elapsed = now - run.start;
	const inPhase = now - run.phaseStartedAt;
	if (run.phase === "thinking") labels.push({ id: "state", text: "thinking" });
	else if (run.phase === "tools") labels.push({ id: "state", text: "running tools" });
	else if (run.phase === "requesting" && inPhase >= WAITING_DELAY) labels.push({ id: "state", text: "waiting" });
	else if (run.thought && now - run.thought.endedAt < THOUGHT_DURATION) {
		labels.push({ id: "state", text: `thought for ${fmtDur(run.thought.duration)}`});
	}
	if (elapsed > 1000) labels.push({ id: "elapsed", text: fmtDur(elapsed) });
	const tokens = Math.round(run.shownLen / 4);
	if (tokens > 0) labels.push({ id: "tokens", text: `${run.phase === "requesting" ? "↑" : "↓"} ${kfmt(tokens)} tok` });
	return labels;
}

export function spinnerHead(run: RunState, now: number, p: Painter = paint, motion = term.motion): SpinnerHead {
	const animate = motion && p.mode === "truecolor";
	const elapsed = Math.max(0, now - run.start);
	const frames = run.glyphFrames;
	const glyph = animate ? frames[Math.floor(elapsed / GLYPH_INTERVAL) % frames.length] : "✻";
	const labels = runLabels(run, now);
	if (!animate) {
		return { glyph: p.tone("brand", glyph), verb: p.tone("brand", run.text), verbCols: run.textCols, labels };
	}
	if (shimmerRevision !== K.themeRevision) {
		brandLab = K.srgbToOklab(K.TOKEN.brand.rgb);
		highlightLab = K.srgbToOklab(K.TOKEN.brandHighlight.rgb);
		labelLab = K.srgbToOklab(K.TOKEN.label.rgb);
		secondaryLab = K.srgbToOklab(K.TOKEN.secondary.rgb);
		shimmerRevision = K.themeRevision;
	}
	const n = run.textCols;
	const pad = 2 * SIGMA;
	const inPhase = Math.max(0, now - run.phaseStartedAt);
	const position = (inPhase % SHIMMER_PERIOD) / SHIMMER_PERIOD;
	const progress = run.phase === "requesting" ? position : 1 - position;
	const x = -pad + (n - 1 + 2 * pad) * progress;
	const intensity = (col: number) => Math.exp(-0.5 * ((col - x) / SIGMA) ** 2);
	const seqOf = (k: number) => (k < 0.02 ? p.seq("brand") : K.fgSeq({ rgb: K.mixLab(brandLab, highlightLab, k), a16: 33 }, p.mode));
	if (run.phase === "thinking" && inPhase >= THINKING_GLOW_DELAY) {
		labels[0].color = { rgb: K.mixLab(labelLab, secondaryLab, wave(inPhase - THINKING_GLOW_DELAY - 500, 2000)), a16: K.TOKEN.label.a16 };
	}
	if (run.phase === "tools") {
		const color = seqOf(0.55 * wave(inPhase - 500, 2000));
		return { glyph: color + glyph + K.RESET_FG, verb: color + run.text + K.RESET_FG, verbCols: n, labels };
	}
	let verb = "", last = "", i = 0;
	for (const ch of run.text) {
		const s = seqOf(intensity(run.colStart[i++]));
		if (s !== last) { verb += s; last = s; }
		verb += ch;
	}
	verb += K.RESET_FG;
	return { glyph: seqOf(0.5 * intensity(0)) + glyph + K.RESET_FG, verb, verbCols: run.textCols, labels };
}

/** Completion notice text (uncolored). `stopReason` of the last assistant message decides the wording. */
export function doneMessage(stopReason: string | undefined, elapsedMs: number, outTokens: number, rnd: <X>(a: X[]) => X = pick): string {
	const word = stopReason === "aborted" ? "Interrupted" : stopReason === "error" ? "Stopped" : undefined;
	if (word) return `✻ ${word} after ${fmtDur(elapsedMs)}`;
	const toks = outTokens > 0 ? ` · ${new Intl.NumberFormat("en-US").format(outTokens)} output tokens` : "";
	return `✻ ${rnd(DONE)} for ${fmtDur(elapsedMs)}${toks} — ${rnd(QUIPS)}`;
}
