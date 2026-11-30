/**
 * Editor rules (pure). The top rule embeds the spinner head while a run is active; both
 * rules can carry a centered "↑/↓ N more" overflow marker. Per-column color escapes come
 * from color.ruleSeqs (cached per width/base/bg/mode), so an idle rule costs one join.
 *
 *   ── ✶ thinking · 18s · ↓ 54 tok ─────────── ↑ 3 more ────
 *   ^^ LEAD columns, then " glyph labels "
 */

import { stripVTControlCharacters } from "node:util";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import * as K from "./color.ts";
import type { Painter } from "./paint.ts";
import type { SpinnerHead } from "./spinner.ts";

export interface RuleInput {
	width: number;
	hidden: number;
	base: K.C;
	bg: K.RGB;
	p: Painter;
}

type Seg = { col: number; text: string; width: number };

/** Centered ` ↑ N more ` marker, or undefined when nothing is hidden or it would collide (< minCol). */
export function overflowSeg(W: number, count: number, arrow: "↑" | "↓", minCol: number, p: Painter): Seg | undefined {
	if (count <= 0) return undefined;
	const text = ` ${arrow} ${count} more `;
	const width = visibleWidth(text);
	const col = Math.floor((W - width) / 2);
	return col >= minCol && width + 2 <= W ? { col, text: p.tone("label", text), width } : undefined;
}

/**
 * Keep the activity visible as the rule narrows, with room for a trailing dash.
 * Drop the previous thinking duration and metrics before shortening the activity.
 */
export function headSeg(W: number, head: SpinnerHead, p: Painter): Seg | undefined {
	const lead = Math.min(K.LEAD, W);
	const all = head.labels;
	const state = all.find((label) => label.id === "state");
	const candidates = [all, all.filter((label) => label.id !== "thought"), all.filter((label) => label.id === "state" || label.id === "elapsed"), state ? [state] : []];
	for (const cand of candidates) {
		if (!cand.length) continue;
		const label = cand.map((l) => l.text).join(" · ");
		const lw = visibleWidth(label);
		const w = 4 + lw; // leading space, glyph, label separator, trailing space
		if (lead + w + 1 > W) continue;
		const painted = cand.some((l) => l.painted !== undefined)
			? cand.map((l) => l.painted ?? p.tone("label", l.text)).join(p.tone("label", " · "))
			: p.tone("label", label);
		return { col: lead, text: ` ${head.glyph} ${painted} `, width: w };
	}
	const labelBudget = W - lead - 5;
	if (state && labelBudget >= 8) {
		const label = truncateToWidth(state.painted ?? state.text, labelBudget, "…");
		const painted = p.mode === "none" ? stripVTControlCharacters(label) : state.painted === undefined ? p.tone("label", label) : label;
		return { col: lead, text: ` ${head.glyph} ${painted} `, width: 4 + visibleWidth(label) };
	}
	return lead + 4 <= W ? { col: lead, text: ` ${head.glyph} `, width: 3 } : undefined;
}

export function topRule(r: RuleInput, head?: SpinnerHead): string {
	const seqs = K.ruleSeqs(r.width, r.base, r.bg, r.p.mode);
	const segs: Seg[] = [];
	const h = head ? headSeg(r.width, head, r.p) : undefined;
	if (head && !h) return K.composeRule(r.width, seqs, r.p.mode); // too narrow for text
	if (h) segs.push(h);
	const o = overflowSeg(r.width, r.hidden, "↑", h ? h.col + h.width + 1 : 1, r.p);
	if (o) segs.push(o);
	return K.composeRule(r.width, seqs, r.p.mode, segs);
}

export function bottomRule(r: RuleInput): string {
	const o = overflowSeg(r.width, r.hidden, "↓", 1, r.p);
	return K.composeRule(r.width, K.ruleSeqs(r.width, r.base, r.bg, r.p.mode), r.p.mode, o ? [o] : []);
}
