import { stripVTControlCharacters } from "node:util";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { themeRevision } from "./color.ts";
import { fmtDur } from "./format.ts";
import { readMagpieRoute, type MagpieRouteResult } from "./magpie.ts";
import { paint, type Painter, type Tone } from "./paint.ts";
import { ACTIVITY_ANIMATIONS } from "./spinner.ts";
import { tabColor } from "./state.ts";
import type { TimelineSnapshot } from "./timeline.ts";

type RouteView = MagpieRouteResult | { state: "loading" };

type InspectLayout = {
	width: number;
	revision: number;
	timeline: string[];
	route?: string[];
};

const safe = (text: string) => stripVTControlCharacters(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
const preciseDuration = (ms: number) => ms < 1000 ? `${Math.round(ms)}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : fmtDur(ms);
const oneLine = (text: string, width: number) => width > 0 ? truncateToWidth(text, width, "…") : "";

function columns(left: string, right: string, width: number): string {
	const rightWidth = visibleWidth(right);
	if (rightWidth >= width - 3) return oneLine(left, width);
	const trimmed = oneLine(left, width - rightWidth - 2);
	return trimmed + " ".repeat(Math.max(0, width - visibleWidth(trimmed) - rightWidth)) + right;
}

function statusTone(status: string): Tone {
	if (status === "429" || status === "408") return "warn";
	if (/^[45]\d\d$/.test(status) || /error|fail|timeout/i.test(status)) return "error";
	if (/^2\d\d$/.test(status) || /^(ok|success)$/i.test(status)) return "ok";
	return "secondary";
}

function routeRows(result: RouteView, width: number, p: Painter): string[] {
	const label = (text: string) => p.tone("secondary", text);
	if (result.state !== "loaded") {
		const messages = {
			loading: "Looking up the latest session request…",
			empty: "Magpie has no route for this session yet.",
			unsupported: "The selected provider does not use Magpie routing.",
			unavailable: "Could not read route details from Magpie.",
		};
		return [p.tone("primary", "Magpie route"), ...wrapTextWithAnsi(label(messages[result.state]), width)];
	}
	const route = result.route;
	const rows = wrapTextWithAnsi(p.tone("primary", "Magpie route · latest session request"), width);
	const field = (name: string, value?: string) => {
		if (value) rows.push(...wrapTextWithAnsi(`${label(name)}  ${p.tone("primary", safe(value))}`, width));
	};
	field("Requested", route.asked);
	field("Group", route.group && route.group !== route.asked ? route.group : undefined);
	if (route.served) field("Served by", route.served);
	else field("Selected", route.model);
	const metrics = [
		route.done === false ? label("in progress") : undefined,
		route.status ? p.tone(statusTone(route.status), safe(route.status)) : undefined,
		route.effort ? label(safe(route.effort)) : undefined,
		route.ttftMs !== undefined ? label(`${preciseDuration(route.ttftMs)} to first token`) : undefined,
		route.ms !== undefined ? label(`${preciseDuration(route.ms)} total`) : undefined,
	].filter(Boolean).join(p.sep);
	if (metrics) rows.push(...wrapTextWithAnsi(metrics, width));
	if (route.tries.length) {
		rows.push("", label(`Attempts · ${route.tries.length}`));
		for (const attempt of route.tries) {
			const code = attempt.status ? p.tone(statusTone(attempt.status), safe(attempt.status)) : "";
			const duration = attempt.ms === undefined ? "" : label(preciseDuration(attempt.ms));
			const effort = attempt.effort ? p.sep + label(safe(attempt.effort)) : "";
			const left = p.tone("primary", safe(attempt.model ?? "Unknown model")) + effort;
			const right = [code, duration].filter(Boolean).join(p.sep);
			if (visibleWidth(left) + visibleWidth(right) + 2 <= width) rows.push(columns(left, right, width));
			else {
				rows.push(...wrapTextWithAnsi(left, width));
				if (right) rows.push(...wrapTextWithAnsi(right, width));
			}
		}
	}
	return rows;
}

function timelineRows(timeline: TimelineSnapshot | undefined, width: number, p: Painter): string[] {
	const title = p.tone("primary", "Timeline");
	const rows = [timeline?.rows.length ? columns(title, p.tone("secondary", "Elapsed"), width) : title];
	if (!timeline?.rows.length) return [...rows, ...wrapTextWithAnsi(p.tone("secondary", "Run a prompt to record a timeline in this session."), width)];
	if (timeline.omitted) rows.push(p.tone("secondary", `${timeline.omitted} earlier activities omitted`));
	const showOffset = width >= 29;
	const offsets = timeline.rows.map(row => `+${row.offset < 1000 ? preciseDuration(row.offset) : fmtDur(row.offset)}`);
	const offsetWidth = showOffset ? Math.max(...offsets.map(text => text.length)) + 2 : 0;
	for (const [index, row] of timeline.rows.entries()) {
		const iconTone = row.status === "error" ? "error" : row.status === "aborted" ? "warn" : "brand";
		const icon = p.tone(iconTone, ACTIVITY_ANIMATIONS[row.kind].still);
		const start = showOffset ? p.tone("secondary", offsets[index].padEnd(offsetWidth)) : "";
		const status = row.status === "running" ? " · active" : row.status === "error" ? " · failed" : row.status === "aborted" ? " · interrupted" : "";
		const elapsed = p.tone("secondary", preciseDuration(row.duration)) + (status ? p.tone(iconTone, status) : "");
		rows.push(columns(`${start}${icon} ${p.tone("primary", safe(row.text))}`, elapsed, width));
	}
	return rows;
}

export async function showInspect(timeline: TimelineSnapshot | undefined, ctx: ExtensionCommandContext): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("Run /tabline inspect in the Pi terminal.", "info");
		return;
	}
	const abort = new AbortController();
	try {
		await ctx.ui.custom<void>((tui, _theme, keys, done) => {
			let route: RouteView = { state: "loading" };
			let scroll = 0;
			let last = 0;
			let page = 1;
			let layout: InspectLayout | undefined;
			void readMagpieRoute(ctx, abort.signal).then(result => {
				if (abort.signal.aborted) return;
				route = result;
				if (layout) layout.route = undefined;
				tui.requestRender();
			});

			return {
				render(width) {
					if (width < 5) return [];
					const inner = width - 4;
					const height = Math.max(1, tui.terminal.rows - 4);
					const border = tabColor();
					const edge = paint.color(border, "│");
					const fit = (text: string) => truncateToWidth(text, inner, "…", true);
					const frameRow = (text: string) => `${edge} ${text} ${edge}`;
					const row = (text: string) => frameRow(fit(text));
					const rule = (first: string, last: string) => paint.color(border, first + "─".repeat(width - 2) + last);
					const status = timeline?.status === "error" ? "failed" : timeline?.status === "aborted" ? "interrupted" : timeline?.status;
					const summary = timeline && status
						? paint.tone("secondary", `${status} · ${preciseDuration(timeline.elapsed)} · ${timeline.turns} ${timeline.turns === 1 ? "turn" : "turns"}`) : "";
					const title = paint.tone("primary", "Run details");
					if (height < 6) return [row(title), row(paint.tone("secondary", "Esc close"))].slice(0, height);
					const narrow = summary && visibleWidth(summary) + 13 > inner && height >= 7;
					const heading = narrow ? [row(title), row(summary)] : [row(columns(title, summary, inner))];
					if (layout?.width !== inner || layout.revision !== themeRevision) {
						layout = { width: inner, revision: themeRevision, timeline: timelineRows(timeline, inner, paint).map(fit) };
					}
					const routeLayout = layout.route ??= [...routeRows(route, inner, paint), ""].map(fit);
					const rowCount = routeLayout.length + layout.timeline.length;
					page = height - heading.length - 4;
					last = Math.max(0, rowCount - page);
					scroll = Math.min(scroll, last);
					const visible = [
						...routeLayout.slice(scroll, scroll + page),
						...layout.timeline.slice(Math.max(0, scroll - routeLayout.length), Math.max(0, scroll + page - routeLayout.length)),
					];
					const controls = last ? "↑↓ scroll · Esc close" : "Esc close";
					const above = scroll ? `↑ ${scroll}` : "";
					const below = last > scroll ? `↓ ${last - scroll}` : "";
					const more = [above, below].filter(Boolean).join(" · ");
					return [rule("╭", "╮"), ...heading, ...visible.map(frameRow), rule("├", "┤"),
						row(columns(paint.tone("secondary", controls), paint.tone("secondary", more), inner)), rule("╰", "╯")];
				},
				handleInput(data) {
					if (keys.matches(data, "tui.select.cancel")) { done(); return; }
					let next = scroll;
					if (keys.matches(data, "tui.select.up")) next--;
					else if (keys.matches(data, "tui.select.down")) next++;
					else if (keys.matches(data, "tui.select.pageUp")) next -= page;
					else if (keys.matches(data, "tui.select.pageDown")) next += page;
					else if (matchesKey(data, "home")) next = 0;
					else if (matchesKey(data, "end")) next = last;
					next = Math.max(0, Math.min(last, next));
					if (next !== scroll) { scroll = next; tui.requestRender(); }
				},
				invalidate() {},
				dispose() { abort.abort(); },
			};
		}, { overlay: true, overlayOptions: { width: 86, anchor: "center", margin: 2 } });
	} finally {
		abort.abort();
	}
}
