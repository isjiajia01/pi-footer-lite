/**
 * Working spinner: run lifecycle, the single run timer, and the per-frame head
 * (animated glyph + a shimmered activity label) that rules.ts embeds into the top rule.
 * Shimmer derived from pi-claude-shimmer 1.0.7 (MIT, ouzhenkun — see LICENSE).
 *
 * One frame timer serves active runs and the first 30 seconds of an animated input prompt.
 * Pi's Working loader is hidden with setWorkingIndicator({frames: []}).
 */

import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ToolExecutionStartEvent } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import * as K from "./color.ts";
import { fmtDur, kfmt } from "./format.ts";
import { paint, term, type Painter } from "./paint.ts";
import { redraw, S, type RunPhase, type RunState, type ToolActivity, type ToolActivityKind } from "./state.ts";

export const DONE = ["Baked", "Brewed", "Churned", "Cogitated", "Cooked", "Crunched", "Percolated", "Pondered", "Sautéed", "Scampered", "Tinkered", "Worked"];
export const QUIPS = ["Fresh out of the oven.", "Nailed it. Probably.", "Tea break earned.", "Another one for the books.", "No bugs were harmed.", "That went smoothly.", "Stretch your legs!", "Ready for the next quest."];
export type ActivityKind = RunPhase | ToolActivityKind | "user" | "retry" | "compaction" | "branchSummary";

// Single-column entries from sindresorhus/cli-spinners (MIT, see LICENSE), with a static frame for reduced motion.
export const ACTIVITY_ANIMATIONS = {
	working: { frames: ["◜", "◠", "◝", "◞", "◡", "◟"], interval: 100, still: "◜" }, // arc
	requesting: { frames: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], interval: 80, still: "⠋" }, // dots
	thinking: { frames: ["✶", "✸", "✹", "✺", "✹", "✷"], interval: 70, still: "✶" }, // star
	responding: { frames: ["▏", "▎", "▍", "▌", "▋", "▊", "▉", "▊", "▋", "▌", "▍", "▎"], interval: 120, still: "▌" }, // growHorizontal
	"tool-input": { frames: ["◰", "◳", "◲", "◱"], interval: 180, still: "◰" }, // squareCorners
	tools: { frames: ["-", "\\", "|", "/"], interval: 130, still: "|" }, // line
	reading: { frames: ["◉", "◎"], interval: 100, still: "◉" }, // toggle9
	editing: { frames: ["▖", "▘", "▝", "▗"], interval: 120, still: "▖" }, // boxBounce
	writing: { frames: ["▁", "▃", "▄", "▅", "▆", "▇", "▆", "▅", "▄", "▃"], interval: 120, still: "▅" }, // growVertical
	searching: { frames: ["⠁", "⠂", "⠄", "⠂"], interval: 120, still: "⠂" }, // bounce
	testing: { frames: ["□", "■"], interval: 120, still: "□" }, // toggle3
	user: { frames: ["◍", "◌"], interval: 100, still: "◍" }, // toggle8
	retry: { frames: ["←", "↖", "↑", "↗", "→", "↘", "↓", "↙"], interval: 100, still: "↻" }, // arrow
	compaction: { frames: ["▓", "▒", "░"], interval: 100, still: "▓" }, // noise
	branchSummary: { frames: ["┤", "┘", "┴", "└", "├", "┌", "┬", "┐"], interval: 100, still: "┬" }, // pipe
} satisfies Record<ActivityKind, { frames: string[]; interval: number; still: string }>;

const SHIMMER_PERIOD = 1500;
const SHIMMER_SIGMA = 2.5;
const THINKING_DURATION_THRESHOLD = 3000;
const THOUGHT_DURATION = 3500;
export const PHASE_LABELS = {
	working: "working",
	requesting: "waiting for response",
	thinking: "thinking",
	responding: "responding",
	"tool-input": "preparing tool",
	tools: "running tools",
} satisfies Record<RunPhase, string>;

const FILE_ACTIONS = new Map<string, ToolActivityKind>([["read", "reading"], ["edit", "editing"], ["write", "writing"]]);
const TOOL_ACTIONS = new Map<string, ToolActivity>([
	["grep", { kind: "searching", text: "searching files" }], ["find", { kind: "searching", text: "finding files" }],
	["ls", { kind: "reading", text: "listing files" }], ["web_search", { kind: "searching", text: "searching the web" }],
	["fetch_content", { kind: "reading", text: "fetching content" }], ["tool_search", { kind: "searching", text: "searching tools" }],
	["codemode", { kind: "tools", text: "running script" }], ["subagent", { kind: "tools", text: "running subagent" }],
]);
const TEST_COMMAND = /^(?:(?:npm|pnpm|yarn|bun|cargo|go|swift)[ \t]+test|node[ \t]+--test|vitest|jest|pytest)(?:[ \t]+[\w./:@=+-]+)*$/;
/** 12.5fps with motion, as Pi's own loader. Pi's regular mode repaints the whole scrollback per frame, so it gets half that. */
export const FRAME_MS = 80;
export const STILL_FRAME_MS = 120;
export const REGULAR_FRAME_MS = 160;
export const frameMs = (mode: unknown = S.tui?.mode) => !term.motion ? STILL_FRAME_MS : mode === "regular" ? REGULAR_FRAME_MS : FRAME_MS;
const USER_PROMPT_MOTION_MS = 30_000;

const pick = <X,>(a: X[]) => a[Math.floor(Math.random() * a.length)];
let shimmerRevision = -1;
let brandLab: K.Lab, highlightLab: K.Lab;
/** Shimmer colors per band, like the rule fade (K.FADE_BAND_DELTA apart): the label changes every frame, so each distinct color is bytes on the wire. */
let shimmerBands = 1;
let shimmerSeqs: { mode: string; seqs: string[] } | undefined;
const segmenter = new Intl.Segmenter();
let lastLabel: { text: string; width: number; glyphs: { text: string; col: number }[] } | undefined;

let frameTimer: ReturnType<typeof setInterval> | undefined;
let frameTimerMs = 0;
let indicatorUi: any;

export function resetRun(run: RunState, now: number): void {
	run.active = true;
	run.start = now;
	run.activeTools = new Map();
	run.thought = undefined;
	run.phase = "working";
	run.phaseStartedAt = now;
	run.responseLen = 0; run.shownLen = 0; run.out = 0;
}

/** Ease shown characters toward received ones: ≥3 chars or 12% of the gap per frame. */
export function easeShown(run: RunState): void {
	const gap = run.responseLen - run.shownLen;
	if (gap > 0) run.shownLen += Math.min(gap, Math.max(3, Math.ceil(gap * 0.12)));
}

export function startRun(ui: any): void {
	if (S.run.active) return;
	resetRun(S.run, Date.now());
	indicatorUi = ui;
	ui?.setWorkingIndicator?.({ frames: [] }); // we draw the spinner; stops pi's loader timer
	syncFrameTimer();
	redraw();
}

export function stopRun(): void {
	S.run.active = false;
	S.run.activeTools.clear();
	try { indicatorUi?.setWorkingIndicator?.(); } catch {}
	indicatorUi = undefined;
	syncFrameTimer();
}

export function setWaitingForUser(waiting: boolean): void {
	S.waitingForUserSince = waiting ? S.waitingForUserSince ?? performance.now() : undefined;
	syncFrameTimer();
	redraw();
}

export function userWaitElapsed(): number | undefined {
	return S.waitingForUserSince === undefined ? undefined : performance.now() - S.waitingForUserSince;
}

export function animateUserWait(elapsed: number): boolean {
	return term.motion && elapsed < USER_PROMPT_MOTION_MS;
}

function syncFrameTimer(): void {
	const elapsed = userWaitElapsed();
	const live = S.enabled && (elapsed === undefined ? S.run.active : animateUserWait(elapsed));
	if (live && frameTimer && frameTimerMs !== frameMs()) { clearInterval(frameTimer); frameTimer = undefined; } // TUI mode switched
	if (live && !frameTimer) {
		frameTimerMs = frameMs();
		frameTimer = setInterval(() => {
			syncFrameTimer();
			if (frameTimer && S.run.active) easeShown(S.run);
			redraw();
		}, frameTimerMs);
		frameTimer.unref?.();
	} else if (!live && frameTimer) {
		clearInterval(frameTimer);
		frameTimer = undefined;
	}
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
		if (duration >= THINKING_DURATION_THRESHOLD) run.thought = { duration, endedAt: now };
	}
	if (phase === "thinking") run.thought = undefined;
	run.phase = phase;
	run.phaseStartedAt = now;
}

export function toolActivity(name: string, args: ToolExecutionStartEvent["args"]): ToolActivity {
	const kind = FILE_ACTIONS.get(name);
	if (kind) {
		const file = typeof args?.path === "string" ? basename(args.path) : "";
		const detail = stripVTControlCharacters(file).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
		return { kind, text: detail ? `${kind} ${stripVTControlCharacters(truncateToWidth(detail, 24, "…"))}` : kind };
	}
	if (name === "bash") {
		return typeof args?.command === "string" && TEST_COMMAND.test(args.command.trim())
			? { kind: "testing", text: "running tests" }
			: { kind: "tools", text: "running command" };
	}
	const known = TOOL_ACTIONS.get(name);
	if (known) return known;
	const detail = typeof name === "string" ? stripVTControlCharacters(name).replace(/[^\w.-]/g, " ").trim() : "";
	return { kind: "tools", text: detail ? `running ${stripVTControlCharacters(truncateToWidth(detail, 24, "…"))}` : PHASE_LABELS.tools };
}

/** Keep tool status active until every overlapping call has finished. */
export function startTool(run: RunState, event: ToolExecutionStartEvent, now: number, activity = toolActivity(event.toolName, event.args)): void {
	run.activeTools.set(event.toolCallId, activity);
	setPhase(run, "tools", now);
}

export function endTool(run: RunState, id: string, now: number): void {
	if (run.activeTools.delete(id) && run.activeTools.size === 0) finishResponse(run, now);
}

export function finishResponse(run: RunState, now: number): void {
	if (!run.activeTools.size) setPhase(run, "working", now);
}

type StreamEvent = { type?: string; delta?: unknown };

export function streamPhase(evt: StreamEvent): RunPhase | undefined {
	switch (evt.type) {
		case "thinking_delta": return typeof evt.delta === "string" && evt.delta.trim() ? "thinking" : undefined;
		case "thinking_end": return "working";
		case "text_start":
		case "text_delta": return "responding";
		case "toolcall_start":
		case "toolcall_delta": return "tool-input";
	}
}

export function onStreamEvent(run: RunState, evt: StreamEvent | undefined, now: number, phase = evt && streamPhase(evt)): void {
	if (!evt) return;
	const type = evt.type;
	if ((type === "thinking_delta" || type === "text_delta" || type === "toolcall_delta") && typeof evt.delta === "string") {
		run.responseLen += evt.delta.length;
	}
	if (phase && !run.activeTools.size && (phase !== "working" || run.phase === "thinking")) setPhase(run, phase, now);
}

/** Visible spinner and optional state, duration, and token labels. */
export interface SpinnerHead {
	glyph: string;
	labels: { id: "state" | "elapsed" | "tokens" | "thought"; text: string; painted?: string }[];
}

type Activity = { kind: ActivityKind; text: string };

function currentActivity(run: RunState): Activity {
	let activity: Activity = { kind: run.phase, text: PHASE_LABELS[run.phase] };
	if (run.phase === "tools") {
		// A child call takes priority until it ends, then the active parent becomes visible again.
		for (const tool of run.activeTools.values()) activity = tool;
	}
	return activity;
}

/** Uncolored labels for a run at `now` (pure). Tokens ≈ shown chars / 4. */
export function runLabels(run: RunState, now: number, activity = currentActivity(run)): SpinnerHead["labels"] {
	const labels: SpinnerHead["labels"] = [{ id: "state", text: activity.text }];
	const elapsed = now - run.start;
	if ((run.phase === "working" || run.phase === "responding") && run.thought && now - run.thought.endedAt < THOUGHT_DURATION) {
		labels.push({ id: "thought", text: `thought for ${fmtDur(run.thought.duration)}` });
	}
	if (elapsed > 1000) labels.push({ id: "elapsed", text: fmtDur(elapsed) });
	const tokens = Math.round(run.shownLen / 4);
	if (tokens > 0) labels.push({ id: "tokens", text: `${run.phase === "requesting" ? "↑" : "↓"} ${kfmt(tokens)} tok` });
	return labels;
}

function shimmerLabel(text: string, elapsed: number, p: Painter): string {
	if (shimmerRevision !== K.themeRevision) {
		brandLab = K.srgbToOklab(K.TOKEN.brand.rgb);
		highlightLab = K.srgbToOklab(K.TOKEN.brandHighlight.rgb);
		shimmerBands = Math.max(1, Math.ceil(Math.hypot(highlightLab[0] - brandLab[0], highlightLab[1] - brandLab[1], highlightLab[2] - brandLab[2]) / K.FADE_BAND_DELTA));
		shimmerSeqs = undefined;
		shimmerRevision = K.themeRevision;
	}
	if (shimmerSeqs?.mode !== p.mode) {
		const seqs = [""];
		for (let band = 1; band <= shimmerBands; band++) seqs.push(K.fgSeq({ rgb: K.mixLab(brandLab, highlightLab, band / shimmerBands), a16: K.TOKEN.brand.a16 }, p.mode));
		shimmerSeqs = { mode: p.mode, seqs };
	}
	if (lastLabel?.text !== text) {
		let width = 0;
		const glyphs = Array.from(segmenter.segment(text), ({ segment }) => {
			const columns = visibleWidth(segment);
			const glyph = { text: segment, col: width + columns / 2 };
			width += columns;
			return glyph;
		});
		lastLabel = { text, width, glyphs };
	}
	const { width, glyphs } = lastLabel;
	// Let the first visible frame catch the trailing edge of the highlight.
	const padding = 1.5 * SHIMMER_SIGMA;
	const x = (elapsed % SHIMMER_PERIOD) / SHIMMER_PERIOD * (width + 2 * padding) - padding;
	const base = p.seq("brand");
	let styled = "";
	let previous = "";
	for (const glyph of glyphs) {
		const intensity = Math.exp(-0.5 * ((glyph.col - x) / SHIMMER_SIGMA) ** 2);
		const band = intensity < 0.02 ? 0 : Math.max(1, Math.round(intensity * shimmerBands));
		const color = band === 0 ? base : shimmerSeqs!.seqs[band];
		if (color !== previous) styled += color;
		styled += glyph.text;
		previous = color;
	}
	return styled + K.RESET_FG;
}

export function activityHead(
	activity: Activity,
	elapsed: number,
	p: Painter = paint,
	motion = term.motion,
	labels: SpinnerHead["labels"] = [{ id: "state", text: activity.text }],
): SpinnerHead {
	const age = Math.max(0, elapsed);
	const animate = motion && p.mode === "truecolor";
	const { frames, interval, still } = ACTIVITY_ANIMATIONS[activity.kind];
	const glyph = animate ? frames[Math.floor(age / interval) % frames.length] : still;
	labels[0].painted = animate ? shimmerLabel(activity.text, age, p) : p.tone("brand", activity.text);
	return { glyph: p.tone("brand", glyph), labels };
}

export function spinnerHead(run: RunState, now: number, p: Painter = paint, motion = term.motion): SpinnerHead {
	const activity = currentActivity(run);
	return activityHead(activity, now - run.phaseStartedAt, p, motion, runLabels(run, now, activity));
}

/** Completion notice text (uncolored). `stopReason` of the last assistant message decides the wording. */
export function doneMessage(stopReason: string | undefined, elapsedMs: number, outTokens: number, rnd: <X>(a: X[]) => X = pick): string {
	const word = stopReason === "aborted" ? "Interrupted" : stopReason === "error" ? "Stopped" : undefined;
	if (word) return `✻ ${word} after ${fmtDur(elapsedMs)}`;
	const toks = outTokens > 0 ? ` · ${new Intl.NumberFormat("en-US").format(outTokens)} output tokens` : "";
	return `✻ ${rnd(DONE)} for ${fmtDur(elapsedMs)}${toks} — ${rnd(QUIPS)}`;
}
