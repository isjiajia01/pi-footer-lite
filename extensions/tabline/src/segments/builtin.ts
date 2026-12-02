/**
 * Built-in segments.
 *
 *   line 1  [project ●][branch]                    [peer-active][peers][statuses…][push][relay]
 *   line 2  [route = model · thinking]             [ctx][cache][out][speed]
 *
 * prio (drop lowest first): line 1 right: peer-active 10, peers 20, statuses 30, push 35,
 * relay 40; line 2: out 10, cache 20, route 30; project, branch, ctx, speed are PINNED.
 */

import { pulseColor } from "../animate.ts";
import { fmtRate, kfmt, prettyModel } from "../format.ts";
import type { Painter, Tone } from "../paint.ts";
import { cacheHit } from "../stats.ts";
import { PINNED, type FooterInput, type Segment } from "./types.ts";

/**
 * One nerd-font glyph per segment, so line 2 reads ` 9.1% ·  98.4% · ↓ 1.3k ·  212/s`
 * instead of `ctx 9.1% · ch 98.4% · out 1.3k · 212 tok/s`. Every glyph is 1 cell in a
 * monospace nerd font (verified against OpenMono Nerd). Without icons the words stay.
 */
export const ICON = {
	branch: "\ue0a0",
	push: "\uf0ee",
	relay: "\uf0ec",
	peers: "\uf10b",
	ctx: "\uf2db",
	cache: "\uf1c0",
	out: "\u2193",
	speed: "\uf0e7",
} as const;

/** The glyph, or the word when the terminal has no icon font (`f.nerd` false). */
const ico = (f: FooterInput, glyph: keyof typeof ICON, word: string) => (f.nerd ? ICON[glyph] : word);

const metric = (f: FooterInput, p: Painter, glyph: keyof typeof ICON, word: string, value: string, tone: Tone = "primary") =>
	p.tone("label", ico(f, glyph, word) + " ") + p.tone(tone, value);

// ─── line 1 left ─────────────────────────────────────────────────

export const project: Segment = {
	id: "project", line: 1, side: "left", order: 0, prio: PINNED,
	render(f, p) {
		const cwd = f.cwd.replace(/\/+$/, "");
		const name = cwd === f.home ? "~" : cwd.slice(cwd.lastIndexOf("/") + 1);
		return p.tone("primary", name) + " " + p.color(f.tabColor, "●");
	},
};

export const branch: Segment = {
	id: "branch", line: 1, side: "left", order: 10, prio: PINNED, join: "space",
	render: (f, p) => (f.branch ? p.tone("label", (f.nerd ? ICON.branch + " " : "") + f.branch) : undefined),
};

// ─── line 1 right: remote-pi (Perch) statuses ────────────────────

export const RELAY_KEY = "remote-pi:relay";
export const SESSION_KEY = "remote-pi:session";
export const PEER_KEY = "remote-pi:peer-active";

export type RelayState = "ok" | "waiting" | "error";
export function relayState(text: string): RelayState {
	if (/disconnect|offline|error|fail|closed|lost/i.test(text)) return "error";
	if (/waiting|pair|retry|\b(?:re)?connect(?:ing)?\b/i.test(text)) return "waiting";
	return "ok";
}

/** Dot for a status; `waiting` pulses (warn, L−0.25, 1200ms sine) when motion is on. */
export function dot(state: RelayState | "off", f: FooterInput, p: Painter): string {
	switch (state) {
		case "ok": return p.tone("ok", "●");
		case "error": return p.tone("error", "●");
		case "off": return p.tone("label", "○");
		case "waiting": return f.motion ? p.color(pulseColor("warn", f.now), "●") : p.tone("warn", "●");
	}
}

export const relay: Segment = {
	id: "relay", line: 1, side: "right", order: 40, prio: 40, claims: [RELAY_KEY],
	render(f, p) {
		const t = f.statuses.get(RELAY_KEY);
		return t ? dot(relayState(t), f, p) + " " + p.tone("secondary", ico(f, "relay", "relay")) : undefined;
	},
	live: (f) => {
		const t = f.statuses.get(RELAY_KEY);
		return !!t && relayState(t) === "waiting";
	},
};

/** `📡 local (2)` → `2 peers`; `📡 host (1)` → `1 peer host`; 0 peers → hidden; unknown → raw. */
export const peers: Segment = {
	id: "peers", line: 1, side: "right", order: 20, prio: 20, claims: [SESSION_KEY],
	render(f, p) {
		const t = f.statuses.get(SESSION_KEY);
		if (!t) return undefined;
		const m = /^📡\s*(\S+)\s*\((\d+)\)$/.exec(t);
		if (!m) return p.tone("secondary", t);
		const n = Number(m[2]);
		if (n === 0) return undefined;
		const host = m[1] === "local" ? "" : ` ${m[1]}`;
		return p.tone("secondary", f.nerd ? `${ICON.peers} ${n}${host}` : `${n} peer${n > 1 ? "s" : ""}${host}`);
	},
};

/** `📱 iPhone` → `iPhone`. */
export const peerActive: Segment = {
	id: "peer-active", line: 1, side: "right", order: 10, prio: 10, claims: [PEER_KEY],
	render(f, p) {
		const t = f.statuses.get(PEER_KEY);
		return t ? p.tone("secondary", /^📱\s*(.+)$/.exec(t)?.[1] ?? t) : undefined;
	},
};

/** Any other extension status, verbatim in secondary gray. `claimed` = keys owned by other segments. */
export function otherStatuses(claimed: ReadonlySet<string>): Segment {
	return {
		id: "statuses", line: 1, side: "right", order: 30, prio: 30,
		render(f, p) {
			const out: string[] = [];
			for (const [key, t] of f.statuses) if (!claimed.has(key)) out.push(p.tone("secondary", t));
			return out;
		},
	};
}

// ─── line 2 left: route ──────────────────────────────────────────

/** What the user sees for the virtual router; `Std` clashed with Magpie's own `group/std`. */
const ROUTER_NAME = "Triage";
/** The tier groups our router picks from, named for what they are rather than for the Magpie group. */
const TIER_NAMES: Record<string, string> = { "group/std": "Cheap", "group/strong": "Strong", "group/model-claude-sonnet": "Rescue" };

/**
 * Virtual router: `Triage → <tier> → <model that answered>`. The tier comes from the assistant message's
 * `model` (a virtual model's messages name the physical group it routed to); the answering member comes from
 * the gateway probe and is the only piece in primary color. Repeats collapse (`Opus 5.5 → Opus 5.5`).
 */
function routerLabel(f: FooterInput, id: string | undefined, p: Painter): string {
    const tierId = f.lastMsg?.model?.replace(/^magpie\//, "");
    const tier = tierId && tierId !== id && tierId !== `router/${id}` ? TIER_NAMES[tierId] ?? routeName(tierId) : undefined;
    const served = f.routedModel ? routeName(f.routedModel) : undefined;
    const names = [ROUTER_NAME, tier, served].filter((n): n is string => Boolean(n));
    const chain = names.filter((n, i) => i === 0 || n.toLowerCase() !== names[i - 1].toLowerCase());
    const arrow = p.tone("label", " → ");
    return chain.map((n, i) => p.tone(i > 0 && i === chain.length - 1 ? "primary" : "secondary", n)).join(arrow);
}

/** `claude/claude-sonnet-5-5` → `Sonnet 5.5`; `group/x` verbatim plus `→ Actual` when another model answered; a virtual router shows its whole chain. */
export function modelLabel(f: FooterInput, p: Painter): string {
    const id = f.modelId;
    // Pi hands extensions the virtual model's own id (`std`), not the `router/std` catalog name.
    if (f.modelProvider === "router" || id?.startsWith("router/")) return routerLabel(f, id, p);
    const group = id?.startsWith("group/");
    const name = group ? id!.slice(6) : id ? prettyModel(id) : "no-model";
    let s = p.tone("secondary", name);
    const actual = f.lastMsg?.responseModel && f.lastMsg.model === id ? f.lastMsg.responseModel : f.routedModel;
    const routed = actual && actual !== id ? routeName(actual) : undefined;
    if (group && routed && routed.toLowerCase() !== name.toLowerCase()) s += p.tone("label", ` → ${routed}`);
    return s;
}

/** Vendor names prettyModel title-cases wrong; the gateway's `served` is a bare id, so fix them here. */
const BRANDS: Array<[RegExp, string]> = [
	[/\bGpt\b/g, "GPT"],
	[/\bGlm\b/g, "GLM"],
	[/\bDeepseek\b/g, "DeepSeek"],
	[/\bMinimax\b/g, "MiniMax"],
	[/\bQwen3?\b/gi, "Qwen"],
	[/\bMimo\b/g, "MiMo"],
];

/**
 * Member ids dash what vendors dot and sometimes end in a build number
 * (`mistral-vibe/deepseek-v4-1-flash-1017`), so `v4-1` → `v4.1` and a trailing 3-4 digit
 * build is dropped before pretty-printing.
 */
const normalizeServed = (t: string) => t.replace(/v(\d+)-(\d+)(?=-|$)/g, "v$1.$2").replace(/-\d{3,4}$/, "");

/** `group/model-gpt-terra` → `GPT Terra`, `claude/claude-haiku-5-5` → `Haiku 5.5`. */
export function routeName(id: string): string {
	const t = id.replace(/^(?:magpie\/)?group\//, "").replace(/^model-/, "");
	let name = prettyModel(normalizeServed(t));
	for (const [re, brand] of BRANDS) name = name.replace(re, brand);
	return name;
}

/**
 * Model + thinking level as ONE piece: they drop together (after out and cache), exactly
 * like the pre-redesign footer. Splitting them is a look change; see DESIGN.md §Layout.
 */
/** `high`, or `low → high` when the gateway ran another effort than Pi asked for (e.g. DeepSeek Flash has no `low`). */
export function effortLabel(f: FooterInput, p: Painter): string | undefined {
	const asked = f.thinkingLevel;
	const used = f.routedEffort;
	if (!asked) return used ? p.tone("primary", used) : undefined;
	if (!used || used.toLowerCase() === asked.toLowerCase()) return p.tone("secondary", asked);
	return p.tone("secondary", asked) + p.tone("label", " → ") + p.tone("primary", used);
}

export const route: Segment = {
	id: "route", line: 2, side: "left", order: 0, prio: 30,
	render(f, p) {
		const effort = effortLabel(f, p);
		return modelLabel(f, p) + (effort ? p.sep + effort : "");
	},
};

// ─── line 2 right: metrics ───────────────────────────────────────

/** Context use: warn ≥ 60%, error ≥ 85%. */
export const ctx: Segment = {
	id: "ctx", line: 2, side: "right", order: 0, prio: PINNED,
	render(f, p) {
		const pct = f.contextPercent;
		const tone: Tone = pct == null ? "primary" : pct >= 85 ? "error" : pct >= 60 ? "warn" : "primary";
		return metric(f, p, "ctx", "ctx", pct == null ? "?" : `${pct.toFixed(1)}%`, tone);
	},
};

/** Cache hit of the last request: warn < 50%, error < 20%; hidden when the provider reports no caching. */
export const cache: Segment = {
	id: "cache", line: 2, side: "right", order: 10, prio: 20,
	render(f, p) {
		const ch = cacheHit(f.lastMsg);
		return ch === undefined ? undefined : metric(f, p, "cache", "ch", `${ch.toFixed(1)}%`, ch < 20 ? "error" : ch < 50 ? "warn" : "primary");
	},
};

export const out: Segment = {
	id: "out", line: 2, side: "right", order: 20, prio: 10,
	render: (f, p) => (f.outTotal > 0 ? metric(f, p, "out", "out", kfmt(f.outTotal)) : undefined),
};

/** Last message speed; brand coral while the agent runs. */
export const speed: Segment = {
	id: "speed", line: 2, side: "right", order: 30, prio: PINNED,
	render: (f, p) =>
		f.tokPerSec === undefined
			? undefined
			: (f.nerd ? p.tone("label", ICON.speed + " ") : "")
				+ p.tone(f.running ? "brand" : "primary", fmtRate(f.tokPerSec))
				+ p.tone("label", f.nerd ? "/s" : " tok/s"),
};
