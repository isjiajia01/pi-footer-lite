import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { applyTheme, BG } from "../src/color.ts";
import { readMagpieRoute } from "../src/magpie.ts";
import { showInspect } from "../src/inspect.ts";
import { createTimeline } from "../src/timeline.ts";

const routeBody = { route: {
	asked: "router/std", group: "group/std", served: "claude-haiku-5-5", done: true, status: 200, ms: 6200, ttft_ms: 1300,
	tries: [{ model: "deepseek-v4.1-flash", status: 429, ms: 250 }, { model: "claude-haiku-5-5", effort: "low", status: 200, ms: 5950 }],
} };
const gateway = { provider: "magpie", id: "group/std", baseUrl: "https://gateway.invalid/v1" };
const ctx = {
	mode: "tui", model: { provider: "router", id: "std" },
	sessionManager: { getSessionId: () => "session a" },
	modelRegistry: { getModelsOfType: () => [gateway], getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "fixture" }) },
};

function exampleRun() {
	let now = 0;
	const timeline = createTimeline(() => now);
	timeline.start();
	timeline.turn();
	now = 3200;
	timeline.stream("thinking");
	now = 8200;
	timeline.stream("thinking");
	now = 15_200;
	timeline.stream("tool-input");
	now = 15_300;
	timeline.startTool("read", { kind: "reading", text: "reading 数据.ts" });
	now = 15_400;
	timeline.startTool("test", { kind: "testing", text: "running tests" });
	now = 15_700;
	timeline.endTool("read", false);
	now = 21_000;
	timeline.startInterruption("user", "waiting for you");
	now = 23_000;
	timeline.endInterruption("user");
	now = 23_400;
	timeline.endTool("test", true);
	timeline.start(); // a continuation before settlement keeps the same run
	timeline.turn();
	now = 24_700;
	timeline.stream("responding");
	now = 26_100;
	timeline.settle("completed");
	return timeline;
}

test("timeline measures visible phases and keeps overlapping tools as individual rows", () => {
	const timeline = exampleRun();
	const snapshot = timeline.snapshot()!;
	assert.equal(snapshot.elapsed, 26_100);
	assert.equal(snapshot.turns, 2);
	assert.equal(snapshot.status, "completed");
	assert.deepEqual(snapshot.rows.map(({ text, offset, duration, status }) => [text, offset, duration, status]), [
		["waiting for response", 0, 3200, undefined], ["thinking", 3200, 12_000, undefined],
		["preparing tool", 15_200, 100, undefined], ["reading 数据.ts", 15_300, 400, undefined],
		["running tests", 15_400, 8000, "error"], ["waiting for you", 21_000, 2000, undefined],
		["waiting for response", 23_400, 1300, undefined], ["responding", 24_700, 1400, undefined],
	]);
	timeline.reset();
	assert.equal(timeline.snapshot(), undefined);
	assert.equal(snapshot.rows.length, 8);
});

test("inspector reads the gateway's latest route and distinguishes empty, unavailable and direct providers", async () => {
	const fetchRoute: typeof fetch = async (url, options) => {
		assert.equal(url, "https://gateway.invalid/v1/magpie/route?session=session%20a");
		assert.equal(new Headers(options?.headers).get("Authorization"), "Bearer fixture");
		return Response.json(routeBody);
	};
	const result = await readMagpieRoute(ctx, undefined, fetchRoute);
	assert.equal(result.state, "loaded");
	if (result.state !== "loaded") return;
	assert.equal(result.route.ttftMs, 1300);
	assert.equal(result.route.served, "claude-haiku-5-5");
	assert.deepEqual(result.route.tries.map(attempt => attempt.status), ["429", "200"]);
	assert.deepEqual(await readMagpieRoute(ctx, undefined, async () => Response.json({ route: null })), { state: "empty" });
	assert.deepEqual(await readMagpieRoute(ctx, undefined, async () => new Response(null, { status: 401 })), { state: "unavailable" });
	assert.deepEqual(await readMagpieRoute({ ...ctx, model: { provider: "other" } }, undefined, fetchRoute), { state: "unsupported" });
});

test("overlay is readable in a narrow window, scrolls to the timeline and cancels its route request on close", async () => {
	const previous = globalThis.fetch;
	let signal: AbortSignal | undefined;
	globalThis.fetch = async (_url, options) => { signal = options?.signal ?? undefined; return Response.json(routeBody); };
	const screens: string[] = [];
	const snapshot = exampleRun().snapshot()!;
	const [first] = snapshot.rows;
	let layouts = 0;
	snapshot.rows[0] = { ...first, get text() { layouts++; return first.text; } };
	try {
		await showInspect(snapshot, {
			...ctx,
			ui: {
				async custom(factory: any, options: any) {
					assert.equal(options.overlay, true);
					let closed = false;
					const tui = { terminal: { rows: 22 }, requestRender() {} };
					const panel = factory(tui, {}, { matches: (data: string, key: string) => data === key }, () => { closed = true; });
					assert.match(stripTerminalSequences(panel.render(38).join("\n")), /Looking up/);
					assert.equal(layouts, 1);
					await new Promise(resolve => setImmediate(resolve));
					assert.match(stripTerminalSequences(panel.render(38).join("\n")), /429/);
					assert.equal(layouts, 1, "the route response only rerenders its own section");
					for (const width of [38, 86]) {
						panel.handleInput("\x1b[H");
						const rows = panel.render(width) as string[];
						assert.ok(rows.length <= tui.terminal.rows - 4);
						assert.ok(rows.every(line => visibleWidth(line) === width));
						const text = stripTerminalSequences(rows.join("\n"));
						assert.match(text, /Magpie route/);
						assert.match(text, /claude-haiku-5-5/);
						assert.match(text, /429/);
						screens.push(text);
					}
					panel.render(38);
					assert.equal(layouts, 3, "the current width owns one bounded layout");
					panel.handleInput("tui.select.pageDown");
					const lower = stripTerminalSequences(panel.render(38).join("\n"));
					assert.equal(layouts, 3, "scrolling reuses the formatted rows");
					tui.terminal.rows = 23;
					panel.render(38);
					assert.equal(layouts, 3, "height only changes the visible slice");
					applyTheme([250, 247, 242]);
					panel.render(38);
					assert.equal(layouts, 4, "palette changes invalidate cached styling");
					assert.match(lower, /Timeline/);
					assert.match(lower, /reading 数据\.ts/);
					assert.match(lower, /8\.0s · failed/);
					panel.handleInput("tui.select.cancel");
					assert.equal(closed, true);
				},
			},
		} as any);
		assert.equal(screens.length, 2);
		assert.equal(signal?.aborted, true);
	} finally {
		applyTheme(BG);
		globalThis.fetch = previous;
	}
});
