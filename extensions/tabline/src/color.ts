/**
 * Color system for tabline: OKLab math, tokens, tab identity colors, fading rules,
 * terminal capability detection and escape output. See ../DESIGN.md.
 * All interpolation happens in OKLab; hex values are derived from OKLCH sources.
 */

export type RGB = [number, number, number];
export type Lab = [number, number, number];
export type ColorMode = "truecolor" | "256" | "16" | "none";
/** A color with its 16-color fallback (SGR code). */
export type C = { rgb: RGB; a16: number; def?: boolean }; // def: use the terminal's default foreground

// ─── OKLab ───────────────────────────────────────────────────────

const toLin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGam = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

export function srgbToOklab([r, g, b]: RGB): Lab {
	const R = toLin(r / 255), G = toLin(g / 255), B = toLin(b / 255);
	const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
	const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
	const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
	return [
		0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
		1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
		0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
	];
}

function oklabToLinear([L, a, b]: Lab): [number, number, number] {
	const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
	return [
		4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
		-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
		-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
	];
}

const inGamut = (v: number[]) => v.every((c) => c >= -1e-4 && c <= 1 + 1e-4);
const linToRgb = (v: number[]): RGB => v.map((c) => Math.round(255 * toGam(Math.min(1, Math.max(0, c))))) as RGB;
export const oklabToSrgb = (lab: Lab): RGB => linToRgb(oklabToLinear(lab));

/** Out-of-gamut colors keep L and h; chroma is bisected down (no hue drift). */
export function oklchToSrgb(L: number, C: number, h: number): RGB {
	const rad = (h * Math.PI) / 180;
	const at = (c: number): Lab => [L, c * Math.cos(rad), c * Math.sin(rad)];
	if (inGamut(oklabToLinear(at(C)))) return oklabToSrgb(at(C));
	let lo = 0, hi = C;
	for (let i = 0; i < 20; i++) {
		const mid = (lo + hi) / 2;
		if (inGamut(oklabToLinear(at(mid)))) lo = mid;
		else hi = mid;
	}
	return oklabToSrgb(at(lo));
}

export function mixLab(A: Lab, B: Lab, t: number): RGB {
	return oklabToSrgb([A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t, A[2] + (B[2] - A[2]) * t]);
}
export const mixOklab = (a: RGB, b: RGB, t: number): RGB => mixLab(srgbToOklab(a), srgbToOklab(b), t);

export const toHex = ([r, g, b]: RGB) => "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();

// ─── Tokens ──────────────────────────────────────────────────────

const N = (L: number) => oklchToSrgb(L, 0.012, 285);
export const BG: RGB = N(0.19);
export const TOKEN = {
	primary: { rgb: N(0.94), a16: 39 },
	secondary: { rgb: N(0.65), a16: 90 },
	label: { rgb: N(0.48), a16: 90 },
	separator: { rgb: N(0.36), a16: 90 },
	ruleNeutral: { rgb: N(0.3), a16: 90 },
	brand: { rgb: oklchToSrgb(0.74, 0.12, 45), a16: 33 },
	brandHighlight: { rgb: oklchToSrgb(0.86, 0.08, 55), a16: 33 },
	ok: { rgb: oklchToSrgb(0.78, 0.14, 155), a16: 92 },
	warn: { rgb: oklchToSrgb(0.8, 0.13, 80), a16: 93 },
	error: { rgb: oklchToSrgb(0.68, 0.17, 25), a16: 91 },
} satisfies Record<string, C>;

// ─── Tab identity colors ─────────────────────────────────────────

export const TAB_HUES = [275, 190, 355, 240, 115, 305];
const TAB_A16 = [34, 36, 35, 34, 32, 35]; // 16-color fallback per hue
let ACTIVE = { L: 0.72, C: 0.09 };
let DIM = { L: 0.4, C: 0.04 };

export function tabColor(index: number, focused: boolean): C {
	const n = TAB_HUES.length;
	const i = ((index % n) + n) % n;
	const { L, C } = focused ? ACTIVE : DIM;
	return { rgb: oklchToSrgb(L, C, TAB_HUES[i]), a16: focused ? TAB_A16[i] : 90 };
}

const RESERVED = [45, 80, 155, 25]; // brand, warn, ok, error
const hueDist = (a: number, b: number) => {
	const d = Math.abs(a - b) % 360;
	return Math.min(d, 360 - d);
};
export function validateHues(hues: number[]): string[] {
	const errs: string[] = [];
	for (const h of hues) for (const r of RESERVED) if (hueDist(h, r) < 25) errs.push(`hue ${h} too close to reserved ${r}`);
	for (let i = 0; i < hues.length; i++)
		for (let j = i + 1; j < hues.length; j++) if (hueDist(hues[i], hues[j]) < 25) errs.push(`hue ${hues[i]} too close to ${hues[j]}`);
	return errs;
}

export function fnv1a32(s: string): number {
	let h = 0x811c9dc5;
	for (const byte of new TextEncoder().encode(s)) {
		h ^= byte;
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h >>> 0;
}

export function assignTabIndex(key: string, taken: Map<number, string>): number {
	const n = TAB_HUES.length;
	const preferred = fnv1a32(key) % n;
	for (let k = 0; k < n; k++) {
		const i = (preferred + k) % n;
		const owner = taken.get(i);
		if (owner === undefined || owner === key) return i;
	}
	return preferred;
}

// ─── Terminal capability + escapes ───────────────────────────────

export function detectMode(env: Record<string, string | undefined> = process.env): ColorMode {
	if (env.NO_COLOR !== undefined) return "none";
	const ct = env.COLORTERM;
	if (ct === "truecolor" || ct === "24bit") return "truecolor";
	if (["iTerm.app", "WezTerm", "ghostty", "vscode", "WarpTerminal"].includes(env.TERM_PROGRAM ?? "")) return "truecolor";
	if ((env.TERM ?? "").includes("256color")) return "256";
	return "16";
}

const CUBE = [0, 95, 135, 175, 215, 255];
let pal256: { idx: number; lab: Lab }[] | undefined;
const near256Cache = new Map<number, number>();
function nearest256(rgb: RGB): number {
	const key = (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
	const hit = near256Cache.get(key);
	if (hit !== undefined) return hit;
	if (!pal256) {
		pal256 = [];
		for (let i = 16; i < 232; i++) {
			const n = i - 16;
			pal256.push({ idx: i, lab: srgbToOklab([CUBE[Math.floor(n / 36)], CUBE[Math.floor(n / 6) % 6], CUBE[n % 6]]) });
		}
		for (let i = 232; i < 256; i++) {
			const v = 8 + 10 * (i - 232);
			pal256.push({ idx: i, lab: srgbToOklab([v, v, v]) });
		}
	}
	const t = srgbToOklab(rgb);
	let best = 16, bd = Infinity;
	for (const p of pal256) {
		const d = (p.lab[0] - t[0]) ** 2 + (p.lab[1] - t[1]) ** 2 + (p.lab[2] - t[2]) ** 2;
		if (d < bd) { bd = d; best = p.idx; }
	}
	if (near256Cache.size > 512) near256Cache.clear();
	near256Cache.set(key, best);
	return best;
}

export const RESET_FG = "\x1b[39m";

/** Foreground escape for a color in the given mode ('' when colors are off). */
export function fgSeq(c: C, mode: ColorMode): string {
	if (c.def && mode !== "none") return RESET_FG;
	switch (mode) {
		case "truecolor": return `\x1b[38;2;${c.rgb[0]};${c.rgb[1]};${c.rgb[2]}m`;
		case "256": return `\x1b[38;5;${nearest256(c.rgb)}m`;
		case "16": return `\x1b[${c.a16}m`;
		default: return "";
	}
}

// ─── Fading rule ─────────────────────────────────────────────────

export const FADE_START = 0.45;
export const FADE_END_MIX = 0.82;
export const LEAD = 2;

/**
 * Largest OKLab distance between neighbouring bands of the fade (about the just-noticeable
 * difference, on a one-row line). The renderer rewrites a whole row whenever any cell in it
 * changes, and the top rule changes on every animation frame, so each distinct color in the
 * fade costs ~18 bytes per frame. Banding keeps the fade's look and shrinks that line.
 */
export const FADE_BAND_DELTA = 0.025;

/** Number of bands the fade from `base` to the background is cut into. */
export function fadeBands(base: RGB, bg: RGB): number {
	const a = srgbToOklab(base), b = srgbToOklab(mixOklab(base, bg, FADE_END_MIX));
	return Math.max(1, Math.ceil(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) / FADE_BAND_DELTA));
}

export function ruleColorAt(i: number, W: number, base: RGB, bg: RGB, bands = fadeBands(base, bg)): RGB {
	const t = W <= 1 ? 0 : i / (W - 1);
	if (t <= FADE_START) return base;
	const u = (t - FADE_START) / (1 - FADE_START);
	const s = u * u * (3 - 2 * u);
	// The last column still lands exactly on FADE_END_MIX.
	return mixOklab(base, bg, Math.round(s * bands) / bands * FADE_END_MIX);
}

const ruleCache = new Map<string, string[]>();
/** Composing the same rule every frame: compare the live tuple first and skip the key string. */
let lastRule: { W: number; base: C; bg: RGB; mode: ColorMode; seqs: string[] } | undefined;
const sameRgb = (a: RGB, b: RGB) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
const sameColor = (a: C, b: C) => a.a16 === b.a16 && sameRgb(a.rgb, b.rgb);
/** Per-column escape sequences of a rule (cached by width/base/bg/mode). */
export function ruleSeqs(W: number, base: C, bg: RGB, mode: ColorMode): string[] {
	const last = lastRule;
	if (last && last.W === W && last.mode === mode && sameColor(last.base, base) && sameRgb(last.bg, bg)) return last.seqs;
	const key = `${W}|${base.rgb.join(",")}|${base.a16}|${bg.join(",")}|${mode}`;
	const hit = ruleCache.get(key);
	if (hit) { lastRule = { W, base, bg, mode, seqs: hit }; return hit; }
	let out: string[];
	if (mode === "none") out = new Array(W).fill("");
	else if (mode === "16") out = new Array(W).fill(fgSeq(base, mode));
	else if (mode === "256") {
		const segs = [fgSeq(base, mode), fgSeq({ rgb: mixOklab(base.rgb, bg, 0.4), a16: 0 }, mode), fgSeq({ rgb: mixOklab(base.rgb, bg, 0.75), a16: 0 }, mode)];
		out = Array.from({ length: W }, (_, i) => {
			const t = W <= 1 ? 0 : i / (W - 1);
			return t <= FADE_START ? segs[0] : t <= 0.75 ? segs[1] : segs[2];
		});
	} else {
		const bands = fadeBands(base.rgb, bg);
		out = Array.from({ length: W }, (_, i) => fgSeq({ rgb: ruleColorAt(i, W, base.rgb, bg, bands), a16: 0 }, mode));
	}
	if (ruleCache.size >= 48) ruleCache.clear();
	ruleCache.set(key, out);
	lastRule = { W, base, bg, mode, seqs: out };
	return out;
}

/** Draw `─` for columns [from, to), merging runs of identical escapes. No trailing reset. */
function dashRun(seqs: string[], from: number, to: number): string {
	let out = "", last: string | undefined;
	for (let i = from; i < to; i++) {
		const s = seqs[i];
		if (s !== last) { out += s; last = s; }
		out += "─";
	}
	return out;
}

// Weak keys share the bounded ruleSeqs lifetime; no per-frame strings are retained.
const plainRules = new WeakMap<string[], { width: number; mode: ColorMode; text: string }>();
// Dash text depends only on (seqs, from, to). Labels keep their column range for whole seconds at a
// time, so a frame is usually two cache hits instead of ~W brand-new escape+glyph strings.
const dashRuns = new WeakMap<string[], Map<string, string>>();
const DASH_RUNS_MAX = 96;

function dashRunCached(seqs: string[], from: number, to: number): string {
	let runs = dashRuns.get(seqs);
	if (!runs) { runs = new Map(); dashRuns.set(seqs, runs); }
	const key = `${from}:${to}`;
	const hit = runs.get(key);
	if (hit !== undefined) return hit;
	const text = dashRun(seqs, from, to);
	if (runs.size >= DASH_RUNS_MAX) runs.clear();
	runs.set(key, text);
	return text;
}

/**
 * Compose a full-width rule with pre-rendered segments (already colored, `width` visible cols)
 * placed at absolute columns. Rule columns keep their absolute gradient position.
 */
export function composeRule(W: number, seqs: string[], mode: ColorMode, segs: { col: number; text: string; width: number }[] = []): string {
	if (segs.length === 0) {
		const cached = plainRules.get(seqs);
		if (cached && cached.width === W && cached.mode === mode) return cached.text;
		const text = dashRun(seqs, 0, W) + (mode === "none" ? "" : RESET_FG);
		plainRules.set(seqs, { width: W, mode, text });
		return text;
	}
	let ordered = segs;
	for (let i = 1; i < segs.length; i++) if (segs[i - 1].col > segs[i].col) { ordered = [...segs].sort((a, b) => a.col - b.col); break; }
	let out = "", col = 0;
	for (const s of ordered) {
		if (s.col < col || s.col + s.width > W) continue;
		out += dashRunCached(seqs, col, s.col) + (mode === "none" ? "" : RESET_FG) + s.text;
		col = s.col + s.width;
	}
	out += dashRunCached(seqs, col, W);
	return mode === "none" ? out : out + RESET_FG;
}

// ─── Light-background theme ──────────────────────────────────────
// Tokens above are tuned for dark terminals. On a light background the same
// pale grays vanish, so applyTheme() rewrites the token table in place.

export const isLightBg = (bg: RGB) => 0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2] > 140;

export let themeRevision = 0;
let lightTheme = false;
const DARK_A16 = Object.fromEntries(Object.entries(TOKEN).map(([k, v]) => [k, v.a16]));

/**
 * Universal palette: one set of mid-lightness tokens (OKLCH L≈0.56-0.66) that keeps >=3:1
 * contrast on both dark (L≈0.19) and light (≈#FAF7F2) backgrounds; primary text follows the
 * terminal's own default foreground. Only the spinner colors adapt to the background.
 */
const lightBrand = oklchToSrgb(0.36, 0.11, 45);
const lightBrandHighlight = oklchToSrgb(0.54, 0.16, 35);
let universal = false;
export function applyUniversal(light = false): void {
	if (universal && light === lightTheme) return;
	universal = true; lightTheme = light; themeRevision++;
	const set = (k: keyof typeof TOKEN, rgb: RGB) => { (TOKEN[k] as C).rgb = rgb; };
	set("primary", N(0.62)); (TOKEN.primary as C).def = true;
	set("secondary", N(0.6)); set("label", N(0.56)); set("separator", N(0.56)); set("ruleNeutral", N(0.58));
	set("brand", light ? lightBrand : oklchToSrgb(0.64, 0.13, 45));
	set("brandHighlight", light ? lightBrandHighlight : oklchToSrgb(0.80, 0.10, 50));
	set("ok", oklchToSrgb(0.62, 0.14, 155)); set("warn", oklchToSrgb(0.66, 0.13, 75));
	set("error", oklchToSrgb(0.62, 0.17, 25));
	ACTIVE = { L: 0.66, C: 0.1 }; DIM = { L: 0.56, C: 0.05 };
	for (const c of Object.values(TOKEN)) c.a16 = 39;
}

export function applyTheme(bg: RGB): boolean {
	const light = isLightBg(bg);
	if (light === lightTheme && !universal) return light;
	if (universal) { universal = false; delete (TOKEN.primary as C).def; lightTheme = !light; }
	lightTheme = light;
	themeRevision++;
	const set = (k: keyof typeof TOKEN, rgb: RGB) => { (TOKEN[k] as C).rgb = rgb; };
	if (light) {
		set("primary", N(0.25)); set("secondary", N(0.42)); set("label", N(0.5));
		set("separator", N(0.48)); set("ruleNeutral", N(0.84));
		set("brand", lightBrand); set("brandHighlight", lightBrandHighlight);
		set("ok", oklchToSrgb(0.48, 0.13, 155)); set("warn", oklchToSrgb(0.52, 0.13, 70));
		set("error", oklchToSrgb(0.5, 0.17, 25));
		ACTIVE = { L: 0.5, C: 0.12 }; DIM = { L: 0.53, C: 0.05 };
		// ANSI palettes are terminal-configurable; default foreground is safer than
		// hardcoded bright white/yellow on light terminals when RGB isn't available.
		for (const c of Object.values(TOKEN)) c.a16 = 39;
	} else {
		for (const [key, c] of Object.entries(TOKEN)) c.a16 = DARK_A16[key];
		set("primary", N(0.94)); set("secondary", N(0.65)); set("label", N(0.48));
		set("separator", N(0.36)); set("ruleNeutral", N(0.3));
		set("brand", oklchToSrgb(0.74, 0.12, 45)); set("brandHighlight", oklchToSrgb(0.86, 0.08, 55));
		set("ok", oklchToSrgb(0.78, 0.14, 155)); set("warn", oklchToSrgb(0.8, 0.13, 80));
		set("error", oklchToSrgb(0.68, 0.17, 25));
		ACTIVE = { L: 0.72, C: 0.09 }; DIM = { L: 0.4, C: 0.04 };
	}
	return light;
}

/** COLORFGBG ("fg;bg", bg 7/15 = light) as an immediate guess before OSC 11 answers. */
export function guessBgFromEnv(env: Record<string, string | undefined> = process.env): RGB | null {
	if (env.COLORFGBG === undefined) return null;
	const bg = Number(env.COLORFGBG.split(";").pop());
	return bg === 7 || bg === 15 ? [250, 247, 242] : null;
}
