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

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { pulse } from "./src/animate.ts";
import { attachBorders, detachBorders, tabEditorFactory } from "./src/editor.ts";
import { footerFactory } from "./src/footer.ts";
import { probeMagpieRoute, stopMagpieProbe } from "./src/magpie.ts";
import { paint } from "./src/paint.ts";
import { beginTurn, doneMessage, endTool, finishResponse, onStreamEvent, setWaitingForUser, startRun, startTool, stopRun } from "./src/spinner.ts";
import { redraw, S } from "./src/state.ts";
import { addMessage, type Msg } from "./src/stats.ts";
import { resolveTab, unregisterTab } from "./src/tab.ts";
import { startFocusReporting, stopBackgroundTracking, stopFocusReporting } from "./src/terminal.ts";

export default function tabline(pi: ExtensionAPI) {
	/** The editor factory we installed (only when no other extension owned the editor). */
	let ownFactory: unknown;
	// Scope the process listener to an installed TUI session; /reload otherwise
	// accumulates old closures (one per extension load) until process exit.
	const exitCleanup = () => unregisterTab();

	const detach = (ctx?: any) => {
		stopFocusReporting();
		stopBackgroundTracking();
		pulse(false);
		detachBorders();
		if (ctx && ownFactory && ctx.ui.getEditorComponent?.() === ownFactory) ctx.ui.setEditorComponent(undefined);
		if (ctx) ownFactory = undefined;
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
			ownFactory = tabEditorFactory;
			ctx.ui.setEditorComponent(tabEditorFactory);
		}
		attachBorders(true);
		startFocusReporting(ctx.ui, S.tui);
	};

	// The biweekly /tune check rides on session_start: the module loads lazily and its own
	// one-shot timer defers the scan, so a not-due start costs one dynamic import + read.
	const autoTune = (ctx: any) => {
		void import("./src/tune-auto.ts").then((m) => m.scheduleAutoTune(ctx)).catch(() => {});
	};

	// ─── session lifecycle ───────────────────────────────────────────
	pi.on("session_start", (_e, ctx) => {
		if (S.enabled) install(ctx);
		S.stats.dirty = true;
		if (S.enabled) {
			autoTune(ctx);
			probeMagpieRoute(ctx, { force: true });
		}
	});
	pi.on("session_shutdown", (_e, ctx: any) => {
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
	pi.on("session_tree" as any, markDirty);
	pi.on("session_compact" as any, markDirty);
	for (const ev of ["session_info_changed", "thinking_level_select"]) pi.on(ev as any, redraw);
	pi.on("model_select" as any, (_e: any, ctx: any) => { redraw(); probeMagpieRoute(ctx, { force: true }); });

	// ─── agent run → spinner + stats ─────────────────────────────────
	const beginRun = (_e: unknown, ctx: any) => {
		if (S.enabled && ctx.mode === "tui" && !S.run.active && attachBorders(true)) startRun(ctx.ui);
	};
	let stopReason: string | undefined;
	pi.on("agent_start", (event, ctx) => {
		stopReason = undefined;
		beginRun(event, ctx);
	});
	pi.on("turn_start", (event, ctx) => {
		beginRun(event, ctx);
		if (S.run.active) beginTurn(S.run, Date.now());
	});
	pi.on("tool_execution_start", (event) => {
		if (S.run.active) startTool(S.run, event, Date.now());
	});
	pi.on("tool_execution_end", (event) => {
		if (S.run.active) endTool(S.run, event.toolCallId, Date.now());
	});
	pi.on("ui_prompt_start", (_event, ctx) => {
		if (ctx.mode === "tui" && S.enabled) setWaitingForUser(true);
	});
	pi.on("ui_prompt_end", (_event, ctx) => {
		if (ctx.mode === "tui") setWaitingForUser(false);
	});
	pi.on("message_start", () => { S.streamStart = undefined; });
	pi.on("message_update", (event: any) => {
		S.streamStart ??= Date.now();
		if (S.run.active) onStreamEvent(S.run, event.assistantMessageEvent, Date.now());
	});
	pi.on("message_end", (e: any, ctx: any) => {
		const m = e?.message as Msg | undefined;
		if (m?.role === "assistant") {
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
		if (!S.run.active) { redraw(); return; }
		finishResponse(S.run, Date.now());
		const last = event.messages.findLast((message) => message.role === "assistant");
		stopReason = last?.stopReason;
	});
	pi.on("agent_before_settle", ({ outcome }) => {
		if (outcome === "error") stopReason = "error";
	});
	pi.on("agent_settled", (event, ctx) => {
		if (!S.run.active) return;
		const elapsed = Date.now() - S.run.start;
		const outTokens = S.run.out;
		stopRun();
		redraw();
		ctx.ui.notify(paint.tone("label", doneMessage(event.aborted ? "aborted" : stopReason, elapsed, outTokens)), "info");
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

	// ─── /tabline on|off ─────────────────────────────────────────────
	pi.registerCommand("tabline", {
		description: "tabline: on | off",
		handler: async (args: string, ctx: any) => {
			const a = (args ?? "").trim();
			if (a === "off") {
				S.enabled = false;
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
