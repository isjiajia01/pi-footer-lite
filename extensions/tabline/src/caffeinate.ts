/**
 * Keep the Mac awake while an agent run is active (replaces the standalone pi-caffeinate package).
 * One `caffeinate` child per run: acquired on agent/turn start, killed on settle. No timers, no
 * polling, nothing while idle. `-w <pid>` makes caffeinate exit on its own when Pi dies (even
 * SIGKILL), so a crash cannot leave an assertion behind.
 *
 *   sleep    `caffeinate -i`     system stays awake, the display may still turn off (default)
 *   display  `caffeinate -d -i`  the display stays on too
 *   off      nothing
 */

import { spawn } from "node:child_process";

export type CaffeinateMode = "sleep" | "display" | "off";

export function parseMode(value: string | undefined): CaffeinateMode | undefined {
	const v = value?.trim().toLowerCase();
	return v === "sleep" || v === "display" || v === "off" ? v : undefined;
}

export interface CaffeinateOptions {
	platform?: string;
	pid?: number;
	env?: Record<string, string | undefined>;
	spawnImpl?: typeof spawn;
}

export interface CaffeinateStatus {
	mode: CaffeinateMode;
	/** caffeinate exists only on macOS. */
	supported: boolean;
	/** A caffeinate child is alive right now. */
	held: boolean;
	/** A run is active, so a child is wanted. */
	wanted: boolean;
	pid: number | undefined;
	/** The command could not be started; retried only after the mode changes. */
	failed: boolean;
}

export function createCaffeinate(opts: CaffeinateOptions = {}) {
	const supported = (opts.platform ?? process.platform) === "darwin";
	const pid = opts.pid ?? process.pid;
	const run = opts.spawnImpl ?? spawn;
	let mode: CaffeinateMode = parseMode((opts.env ?? process.env).TABLINE_CAFFEINATE) ?? "sleep";
	let wanted = false;
	let failed = false;
	let child: ReturnType<typeof spawn> | undefined;

	function stop(): void {
		const old = child;
		child = undefined;
		if (!old) return;
		try { old.kill("SIGTERM"); } catch { /* already gone */ }
	}

	function start(): void {
		if (child || !wanted || !supported || failed || mode === "off") return;
		try {
			const c = run("caffeinate", [...(mode === "display" ? ["-d"] : []), "-i", "-w", String(pid)], { stdio: "ignore" });
			c.once("error", () => { if (child === c) { child = undefined; failed = true; } });
			c.once("exit", () => { if (child === c) child = undefined; });
			c.unref();
			child = c;
		} catch {
			failed = true;
		}
	}

	return {
		/** A run started. Idempotent: a second call while held costs one boolean check. */
		acquire(): void { wanted = true; start(); },
		/** The run settled, or Pi is shutting down. */
		release(): void { wanted = false; stop(); },
		/** Switch mode; a held assertion restarts with the new flags. */
		setMode(next: CaffeinateMode): void {
			if (next === mode) return;
			mode = next;
			failed = false;
			stop();
			start();
		},
		status(): CaffeinateStatus {
			return { mode, supported, held: child !== undefined, wanted, pid: child?.pid, failed };
		},
	};
}

export type Caffeinate = ReturnType<typeof createCaffeinate>;

/** One line for `/caffeinate status`. */
export function describeCaffeinate(s: CaffeinateStatus): string {
	if (!s.supported) return "caffeinate: only available on macOS";
	if (s.failed) return "caffeinate: the caffeinate command could not be started";
	if (s.mode === "off") return "caffeinate: off";
	const detail = s.mode === "display" ? "system and display stay awake" : "system stays awake, display may sleep";
	return `caffeinate: ${s.mode} · ${s.held ? `holding (pid ${s.pid})` : "idle, holds while Pi works"} · ${detail}`;
}
