/**
 * Terminal I/O beyond rendering: focus reporting (DECSET 1004 → `ESC[I` / `ESC[O`) and the
 * automatic system appearance and OSC 11 background tracking for rule fades. No polling.
 */

import * as piTui from "@earendil-works/pi-tui";
import { setFocus, stopFocus } from "./animate.ts";
import { redraw, S } from "./state.ts";
import * as K from "./color.ts";
import { execFile, execFileSync } from "node:child_process";
import { appearanceProbe } from "./appearance.ts";

/** macOS appearance is authoritative in auto mode; preserve the last choice on a failed probe. */
export function systemIsLight(
	env: Record<string, string | undefined> = process.env,
	platform: string = process.platform,
	read: () => string = () => execFileSync("defaults", ["read", "-g"], {
		encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 500,
	}),
): boolean {
	const theme = env.TABLINE_THEME ?? "universal"; // universal: one palette for any background
	if (theme === "light") return true;
	if (theme !== "auto") return false;
	if (platform === "darwin") {
		try { return !/AppleInterfaceStyle\s*=\s*"?Dark"?\s*;/i.test(read()); }
		catch { return lastLight ?? !!K.guessBgFromEnv(env); }
	}
	return !!K.guessBgFromEnv(env);
}

/** Initial attach remains synchronous to avoid flashing the wrong palette on the first frame. */
const isUniversal = () => (process.env.TABLINE_THEME ?? "universal") === "universal";
const lightBg: K.RGB = [250, 247, 242];
let lastLight: boolean | undefined;
let backgroundKnown = false;

function syncTabColors(): void {
	S.tab.active = K.tabColor(S.tab.index, true);
	S.tab.dim = K.tabColor(S.tab.index, false);
}

function applyUniversalTheme(): void {
	lastLight = undefined;
	K.applyUniversal(K.isLightBg(S.bg));
	syncTabColors();
}

export function syncTheme(): void {
	focusProbe.cancel();
	if (isUniversal()) {
		S.bg = K.guessBgFromEnv() ?? K.BG;
		applyUniversalTheme();
	} else {
		applyAppearance(systemIsLight());
	}
	queueMicrotask(redraw);
}

function applyAppearance(light: boolean): void {
	lastLight = light;
	const fallback = light ? lightBg : K.BG;
	if (!backgroundKnown) S.bg = fallback;
	const revision = K.themeRevision;
	K.applyTheme(fallback);
	syncTabColors();
	if (K.themeRevision !== revision) queueMicrotask(redraw);
}

const focusProbe = appearanceProbe(
	() => new Promise<string>((resolve, reject) => execFile("defaults", ["read", "-g"],
		{ encoding: "utf8", timeout: 500, maxBuffer: 1024 * 1024 },
		(error, stdout) => error ? reject(error) : resolve(stdout))),
	text => applyAppearance(systemIsLight(process.env, process.platform, () => text)),
);

/** Focus-in must not block terminal input on a preferences subprocess (~14ms here). */
export function refreshTheme(): void {
	if (isUniversal()) { focusProbe.cancel(); return; }
	if (process.platform !== "darwin" || (process.env.TABLINE_THEME ?? "dark") !== "auto") {
		focusProbe.cancel();
		applyAppearance(systemIsLight());
	} else focusProbe.request();
}

let unsubInput: (() => void) | undefined;
let writeFocusMode: ((sequence: string) => void) | undefined;

/** Pi's fullscreen renderer owns terminal focus reporting and consumes its events. */
export function startFocusReporting(ui: any, tui?: any): void {
	if (!process.stdout.isTTY || (tui && piTui.isViewportTUI?.(tui))) return;
	writeFocusMode = (sequence) => {
		try {
			if (tui?.terminal?.write) tui.terminal.write(sequence);
			else process.stdout.write(sequence);
		} catch {}
	};
	unsubInput = ui.onTerminalInput((d: string) => {
		if (d === "\x1b[I") { refreshTheme(); setFocus(true); return { consume: true }; }
		if (d === "\x1b[O") { setFocus(false); return { consume: true }; }
		return undefined;
	});
	writeFocusMode("\x1b[?1004h");
}

/** Undo startFocusReporting and snap back to the focused color. Idempotent. */
export function stopFocusReporting(): void {
	focusProbe.cancel();
	unsubInput?.();
	unsubInput = undefined;
	writeFocusMode?.("\x1b[?1004l");
	writeFocusMode = undefined;
	stopFocus();
	S.focusP = 1;
}

let unsubscribeScheme: (() => void) | undefined;
let backgroundQuery = 0;

function updateBackground(bg: K.RGB): void {
	backgroundKnown = true;
	if (bg.every((channel, i) => channel === S.bg[i])) return;
	S.bg = bg;
	if (isUniversal()) applyUniversalTheme();
	redraw();
}

export function stopBackgroundTracking(): void {
	unsubscribeScheme?.();
	unsubscribeScheme = undefined;
	backgroundQuery++;
	backgroundKnown = false;
}

/** Track OSC 11 through pi, including late replies and terminal appearance changes. */
export function startBackgroundTracking(tui: any): void {
	const query = () => {
		const id = ++backgroundQuery;
		const receive = (colors: any) => {
			if (id !== backgroundQuery) return;
			const b = colors?.background;
			if (!b || ![b.r, b.g, b.b].every(Number.isFinite)) return;
			const scale = Math.max(b.r, b.g, b.b) > 255 ? 257 : 1;
			updateBackground([Math.round(b.r / scale), Math.round(b.g / scale), Math.round(b.b / scale)]);
		};
		try {
			void Promise.resolve(tui?.queryTerminalColors?.({ timeoutMs: 100, onLateReply: receive })).then(receive).catch(() => {});
		} catch {}
	};
	unsubscribeScheme = tui?.onTerminalColorSchemeChange?.((scheme: "light" | "dark") => {
		if (K.isLightBg(S.bg) !== (scheme === "light")) updateBackground(scheme === "light" ? lightBg : K.BG);
		query();
	});
	query();
}
