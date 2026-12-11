/**
 * tabline — one extension for pi's editor rules, working spinner and status bar.
 *
 *   ── ✶ thinking · 18s · ↓ 54 tok ──────────────   top rule (spinner embedded)
 *   ▏ input
 *   ─────────────────────────────────────────────   bottom rule
 *   10.14_Slip ●  main                 1 peer · ● relay
 *   Sonnet 5.5 · low  ctx 9.1% · ch 98.8% · out 13k · 212 tok/s
 *
 * This file only wires pi events to the modules in src/ (see DESIGN.md for the map).
 * The spinner shares one timer across agent runs and animated input prompts. Focus and
 * live footer indicators have their own timers. Rule strings are cached per width and color.
 * Off switch: /tabline off. Uninstall: delete the directory + /reload.
 * Shimmer derived from pi-claude-shimmer (MIT, ouzhenkun — see LICENSE).
 */

import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { pulse } from "./src/animate.ts";
import { createCaffeinate, describeCaffeinate, parseMode } from "./src/caffeinate.ts";
import { attachBorders, detachBorders, onSuggestionInput, suggestionTarget, TabEditor } from "./src/editor.ts";
import { footerFactory } from "./src/footer.ts";
import { probeMagpieRoute, stopMagpieProbe } from "./src/magpie.ts";
import { paint } from "./src/paint.ts";
import { beginTurn, doneMessage, endTool, finishResponse, onStreamEvent, setWaitingForUser, startRun, startTool, stopRun, streamPhase, toolActivity } from "./src/spinner.ts";
import { redraw, S } from "./src/state.ts";
import { addMessage, type Msg } from "./src/stats.ts";
import { createPromptSuggestions, summarizeRun } from "./src/suggestions.ts";
import { resolveTab, unregisterTab } from "./src/tab.ts";
import { startFocusReporting, stopBackgroundTracking, stopFocusReporting } from "./src/terminal.ts";
import { createTimeline } from "./src/timeline.ts";

export default function tabline(pi: ExtensionAPI) {
	/** The editor factory we installed (only when no other extension owned the editor). */
	let ownFactory: Parameters<ExtensionUIContext["setEditorComponent"]>[0];
	let mainEditor: TabEditor | undefined;
	let activeSideRuns = 0;
	const suggestions = createPromptSuggestions();
	onSuggestionInput(suggestions.cancel);
	const caffeinate = createCaffeinate();
	/** Where a draft can go right now: our own editor while it is mounted, else a decorated foreign one. */
	const currentTarget = (ctx: any) => suggestionTarget(ownFactory && ctx.ui.getEditorComponent?.() === ownFactory ? mainEditor : undefined);
	let noTargetNoted = false;
	const clearSuggestion = () => {
		suggestions.cancel();
		mainEditor?.setSuggestion();
		suggestionTarget()?.setSuggestion();
	};
	pi.events?.on("supi:side-run:start", () => { activeSideRuns++; });
	pi.events?.on("supi:side-run:end", () => { activeSideRuns = Math.max(0, activeSideRuns - 1); });
	let hidesThinkingLabel = false;
	const timeline = createTimeline();
	let inspecting = false;
	// Scope the process listener to an installed TUI session; /reload otherwise
	// accumulates old closures (one per extension load) until process exit.
	const exitCleanup = () => unregisterTab();

	const detach = (ctx?: any) => {
		stopFocusReporting();
		stopBackgroundTracking();
		pulse(false);
		detachBorders();
		if (ctx && ownFactory && ctx.ui.getEditorComponent?.() === ownFactory) ctx.ui.setEditorComponent(undefined);
		if (ctx) {
			clearSuggestion();
			ownFactory = undefined;
			mainEditor = undefined;
			if (hidesThinkingLabel) ctx.ui.setHiddenThinkingLabel?.();
			hidesThinkingLabel = false;
		}
	};

	const install = (ctx: any) => {
		if (ctx.mode && ctx.mode !== "tui") return;
		process.removeListener("exit", exitCleanup);
		process.once("exit", exitCleanup);
		detach();
		S.stats.dirty = true;
		resolveTab(String(ctx.cwd ?? process.cwd()));
		ctx.ui.setFooter(footerFactory(ctx));
		if (!ctx.ui.getEditorComponent?.()) {
			let isMain = true;
			ownFactory = (tui, theme, keybindings) => {
				const editor = new TabEditor(tui, theme, keybindings, isMain);
				if (isMain) {
					isMain = false;
					S.tui = tui;
					mainEditor = editor;
				}
				return editor;
			};
			ctx.ui.setEditorComponent(ownFactory);
		}
		attachBorders(true);
		if (ctx.ui.setHiddenThinkingLabel && !hidesThinkingLabel) {
			ctx.ui.setHiddenThinkingLabel(""); // the border shows live thinking
			hidesThinkingLabel = true;
		}
		startFocusReporting(ctx.ui, S.tui);
	};

	// A lightweight scheduler checks the saved state after startup. Only a due check
	// loads the advisor and starts its worker.
	const autoTune = (ctx: any) => {
		void import("./src/tune-auto.ts").then((m) => m.scheduleAutoTune(ctx)).catch(() => {});
	};

	// ─── session lifecycle ───────────────────────────────────────────
	pi.on("session_start", (_e, ctx) => {
		timeline.reset();
		clearSuggestion();
		activeSideRuns = 0;
		noTargetNoted = false;
		if (ctx.mode === "tui") suggestions.configure(ctx);
		if (S.enabled) install(ctx);
		S.stats.dirty = true;
		if (S.enabled) {
			autoTune(ctx);
			probeMagpieRoute(ctx, { force: true });
		}
	});
	pi.on("session_shutdown", (_e, ctx: any) => {
		caffeinate.release();
		timeline.reset();
		setWaitingForUser(false);
		stopRun();
		stopMagpieProbe();
		detach(ctx);
		unregisterTab();
		process.removeListener("exit", exitCleanup);
		S.tab.key = "";
		S.tui = undefined;
	});
	const markDirty = () => { S.stats.dirty = true; };
	pi.on("session_tree", () => { clearSuggestion(); markDirty(); });
	pi.on("session_before_compact", ({ reason }) => {
		timeline.startInterruption("compaction", reason === "overflow" ? "compacting after context overflow" : "compacting context");
	});
	pi.on("session_compact", () => {
		markDirty();
		timeline.endInterruption("compaction");
	});
	pi.on("session_compact_failed", ({ aborted }) => timeline.endInterruption("compaction", aborted ? "aborted" : "error"));
	for (const ev of ["session_info_changed", "thinking_level_select"]) pi.on(ev as any, redraw);
	pi.on("model_select" as any, (_e: any, ctx: any) => { redraw(); probeMagpieRoute(ctx, { force: true }); });

	// ─── agent run → spinner + stats ─────────────────────────────────
	const beginRun = (_e: unknown, ctx: any) => {
		if (S.enabled && ctx.mode === "tui" && !S.run.active && attachBorders(true)) startRun(ctx.ui);
	};
	let stopReason: string | undefined;
	pi.on("agent_start", (event, ctx) => {
		if (ctx.mode === "tui") caffeinate.acquire();
		clearSuggestion();
		stopReason = undefined;
		if (ctx.mode === "tui" && S.enabled) timeline.start();
		beginRun(event, ctx);
	});
	pi.on("turn_start", (event, ctx) => {
		clearSuggestion(); // a hook continued the run after agent_end
		if (ctx.mode === "tui") caffeinate.acquire();
		if (ctx.mode === "tui" && S.enabled) timeline.start();
		timeline.turn();
		beginRun(event, ctx);
		if (S.run.active) beginTurn(S.run, Date.now());
	});
	pi.on("tool_execution_start", (event, ctx) => {
		if (!S.enabled || ctx.mode !== "tui") return;
		const activity = toolActivity(event.toolName, event.args);
		timeline.startTool(event.toolCallId, activity);
		if (S.run.active) startTool(S.run, event, Date.now(), activity);
	});
	pi.on("tool_execution_end", (event) => {
		timeline.endTool(event.toolCallId, event.isError);
		if (S.run.active) endTool(S.run, event.toolCallId, Date.now());
	});
	pi.on("ui_prompt_start", (_event, ctx) => {
		if (ctx.mode !== "tui" || !S.enabled || inspecting) return;
		timeline.startInterruption("user", "waiting for you");
		setWaitingForUser(true);
	});
	pi.on("ui_prompt_end", (_event, ctx) => {
		if (ctx.mode !== "tui" || inspecting) return;
		timeline.endInterruption("user");
		setWaitingForUser(false);
	});
	pi.on("message_start", () => { S.streamStart = undefined; });
	pi.on("message_update", ({ assistantMessageEvent }) => {
		const now = Date.now();
		S.streamStart ??= now;
		const phase = assistantMessageEvent && streamPhase(assistantMessageEvent);
		if (phase) timeline.stream(phase);
		if (S.run.active) onStreamEvent(S.run, assistantMessageEvent, now, phase);
	});
	pi.on("message_end", (e: any, ctx: any) => {
		const m = e?.message as Msg | undefined;
		if (m?.role === "assistant") {
			timeline.working();
			const now = Date.now();
			if (S.run.active) {
				finishResponse(S.run, now);
				S.run.out += m.usage?.output ?? 0;
			}
			addMessage(S.stats, m, now, S.streamStart);
			S.streamStart = undefined;
			probeMagpieRoute(ctx);
		} else if (m?.role === "toolResult") addMessage(S.stats, m, Date.now(), undefined);
		redraw();
	});
	pi.on("agent_end", (event, ctx) => {
		S.stats.dirty = true;
		probeMagpieRoute(ctx);
		timeline.working();
		const last = event.messages.findLast((message) => message.role === "assistant");
		stopReason = last?.stopReason;
		if (S.run.active) finishResponse(S.run, Date.now());
		else redraw();
		// Ask for the draft now; it shows once the run settles.
		if (ctx.mode !== "tui" || !last || last.stopReason !== "stop" || activeSideRuns) return;
		const target = currentTarget(ctx);
		if (target) void suggestions.start(ctx, target, last, summarizeRun(event.messages));
		else if (!noTargetNoted && S.enabled && suggestions.configured()) {
			noTargetNoted = true;
			ctx.ui.notify("Prompt suggestions are off: the mounted editor does not support them.", "info");
		}
	});
	pi.on("agent_before_settle", ({ outcome }) => {
		if (outcome === "error") {
			stopReason = "error";
			suggestions.cancel();
		}
	});
	pi.on("agent_settled", (event, ctx) => {
		caffeinate.release();
		timeline.settle(event.aborted ? "aborted" : stopReason === "error" ? "error" : "completed");
		if (S.run.active) {
			const elapsed = Date.now() - S.run.start;
			const outTokens = S.run.out;
			stopRun();
			redraw();
			ctx.ui.notify(paint.tone("label", doneMessage(event.aborted ? "aborted" : stopReason, elapsed, outTokens)), "info");
		}
		if (event.aborted || stopReason === "error" || activeSideRuns) suggestions.cancel();
		else suggestions.release(ctx);
	});

	// The advisor has no startup scan or event hooks; even its modules load on demand.
	let tuning = false;
	pi.registerCommand("tune", {
		description: "Offline cost advisor: /tune [--days 1..90] [--sessions 1..200]",
		handler: async (args: string, ctx: any) => {
			if (tuning) { ctx.ui.notify("Tuning advisor is already open.", "info"); return; }
			tuning = true;
			try { await (await import("./src/tune.ts")).runTune(args, ctx); }
			finally { tuning = false; }
		},
	});

	// ─── /caffeinate ─────────────────────────────────────────────────
	pi.registerCommand("caffeinate", {
		description: "Keep the Mac awake while Pi works: sleep | display | off | status",
		getArgumentCompletions(prefix) {
			const items = ["sleep", "display", "off", "status"].filter(value => value.startsWith(prefix)).map(value => ({ value, label: value }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const a = (args ?? "").trim().toLowerCase();
			if (a && a !== "status") {
				const next = a === "stop" ? "off" : parseMode(a);
				if (!next) { ctx.ui.notify("usage: /caffeinate sleep | display | off | status", "warning"); return; }
				caffeinate.setMode(next);
			}
			ctx.ui.notify(describeCaffeinate(caffeinate.status()), "info");
		},
	});

	// ─── /tabline ────────────────────────────────────────────────────
	pi.registerCommand("tabline", {
		description: "tabline: inspect | on | off",
		getArgumentCompletions(prefix) {
			const items = ["inspect", "on", "off"].filter(value => value.startsWith(prefix)).map(value => ({ value, label: value }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const a = (args ?? "").trim();
			if (a === "inspect") {
				if (inspecting) return;
				inspecting = true;
				const snapshot = timeline.snapshot();
				try { await (await import("./src/inspect.ts")).showInspect(snapshot, ctx); }
				finally { inspecting = false; }
				return;
			}
			if (a === "off") {
				S.enabled = false;
				timeline.reset();
				setWaitingForUser(false);
				stopRun();
				detach(ctx);
				ctx.ui.setFooter(undefined);
			} else if (a === "on") {
				S.enabled = true;
				install(ctx);
			}
			ctx.ui.notify(`tabline: ${S.enabled ? "on" : "off"}`, "info");
		},
	});
}
