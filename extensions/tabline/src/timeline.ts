import { PHASE_LABELS, type ActivityKind } from "./spinner.ts";
import type { RunPhase, ToolActivity } from "./state.ts";

type Outcome = "completed" | "aborted" | "error";
type Span = {
	kind: ActivityKind;
	text: string;
	start: number;
	end?: number;
	outcome?: Outcome;
};

export type TimelineSnapshot = {
	status: Outcome | "running";
	elapsed: number;
	turns: number;
	omitted: number;
	rows: { kind: ActivityKind; text: string; offset: number; duration: number; status?: Outcome | "running" }[];
};

const MAX_SPANS = 240;
const MIN_WORKING_MS = 50;

/** Most recent run in this session. Tool spans can overlap each other and a user prompt. */
export function createTimeline(clock = () => performance.now()) {
	let run: { start: number; end?: number; turns: number; outcome?: Outcome; omitted: number; spans: Span[] } | undefined;
	let phase: Span | undefined;
	const tools = new Map<string, Span>();
	const interruptions = new Map<"user" | "compaction", Span>();

	function append(kind: ActivityKind, text: string, start: number): Span {
		const span = { kind, text, start };
		if (run!.spans.length === MAX_SPANS) {
			run!.spans.shift();
			run!.omitted++;
		}
		run!.spans.push(span);
		return span;
	}

	function changePhase(next: RunPhase | undefined, now: number): void {
		if (!run || run.end !== undefined || phase?.kind === next) return;
		if (phase) phase.end = now;
		phase = next ? append(next, PHASE_LABELS[next], now) : undefined;
	}

	return {
		reset() {
			run = undefined;
			phase = undefined;
			tools.clear();
			interruptions.clear();
		},
		start() {
			if (run && run.end === undefined) return;
			const now = clock();
			run = { start: now, turns: 0, omitted: 0, spans: [] };
			changePhase("working", now);
		},
		turn() {
			if (!run || run.end !== undefined) return;
			run.turns++;
			changePhase("requesting", clock());
		},
		stream(next: RunPhase) {
			if (!tools.size && !interruptions.has("compaction") && phase?.kind !== next && (next !== "working" || phase?.kind === "thinking")) {
				changePhase(next, clock());
			}
		},
		working() {
			if (!tools.size && !interruptions.has("compaction")) changePhase("working", clock());
		},
		startTool(id: string, activity: ToolActivity) {
			if (!run || run.end !== undefined || tools.has(id)) return;
			const now = clock();
			changePhase(undefined, now);
			tools.set(id, append(activity.kind, activity.text, now));
		},
		endTool(id: string, failed: boolean) {
			const span = tools.get(id);
			if (!span) return;
			span.end = clock();
			span.outcome = failed ? "error" : undefined;
			tools.delete(id);
			if (!tools.size) changePhase("working", span.end);
		},
		startInterruption(kind: "user" | "compaction", text: string) {
			if (!run || run.end !== undefined || interruptions.has(kind)) return;
			const now = clock();
			if (kind === "compaction") changePhase(undefined, now);
			interruptions.set(kind, append(kind, text, now));
		},
		endInterruption(kind: "user" | "compaction", outcome?: Outcome) {
			const span = interruptions.get(kind);
			if (!span) return;
			span.end = clock();
			span.outcome = outcome;
			interruptions.delete(kind);
			if (kind === "compaction" && !tools.size) changePhase("working", span.end);
		},
		settle(outcome: Outcome) {
			if (!run || run.end !== undefined) return;
			const now = clock();
			changePhase(undefined, now);
			for (const span of [...tools.values(), ...interruptions.values()]) {
				span.end = now;
				span.outcome = outcome === "completed" ? undefined : outcome;
			}
			tools.clear();
			interruptions.clear();
			run.end = now;
			run.outcome = outcome;
		},
		snapshot(): TimelineSnapshot | undefined {
			if (!run) return undefined;
			const { start, end, turns, omitted, outcome, spans } = run;
			const now = end ?? clock();
			return {
				status: outcome ?? "running", elapsed: now - start, turns, omitted,
				rows: spans.filter(span => span.end === undefined || span.end - span.start >= (span.kind === "working" ? MIN_WORKING_MS : 0)).map(span => ({
					kind: span.kind, text: span.text, offset: span.start - start,
					duration: (span.end ?? now) - span.start,
					status: span.outcome ?? (span.end === undefined ? "running" : undefined),
				})),
			};
		},
	};
}
