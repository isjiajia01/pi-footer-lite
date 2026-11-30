/**
 * Load smoke test through pi's real extension loader (jiti, the same path pi uses on
 * startup and /reload), then a short lifecycle against a mock ctx.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, "..", "index.ts");
// isolate the tab registry ($TMPDIR/pi-tabline) from live pi tabs; read at import time
const regTmp = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "tabline-load-"));
process.env.TMPDIR = regTmp;
process.env.TABLINE_AUTOTUNE = "0"; // the biweekly /tune check must not read the real corpus
after(() => fs.rmSync(regTmp, { recursive: true, force: true }));

test("pi's loader loads index.ts and registers /tabline + lifecycle handlers", async () => {
	const pkg = fs.realpathSync(path.join(here, "..", "..", "..", "node_modules", "@earendil-works", "pi-coding-agent"));
	const loader = await import(pathToFileURL(path.join(pkg, "dist", "core", "extensions", "loader.js")).href);
	const r = await loader.loadExtensions([entry], here);
	assert.deepEqual(r.errors, []);
	const ext = r.extensions[0];
	assert.ok(ext.commands.has("tabline"));
	assert.ok(ext.commands.has("tune"));
	for (const ev of ["session_start", "session_shutdown", "agent_start", "turn_start", "message_update", "message_end",
		"tool_execution_start", "tool_execution_end", "ui_prompt_start", "ui_prompt_end", "agent_end", "agent_before_settle", "agent_settled"])
		assert.ok(ext.handlers.has(ev), `handler ${ev}`);
});

test("real loader invokes lazy /tune in a copyable viewer without a model turn or settings write", async () => {
	const pkg = fs.realpathSync(path.join(here, "..", "..", "..", "node_modules", "@earendil-works", "pi-coding-agent"));
	const loader = await import(pathToFileURL(path.join(pkg, "dist", "core", "extensions", "loader.js")).href);
	const r = await loader.loadExtensions([entry], here);
	assert.deepEqual(r.errors, []);
	const fixture = fs.mkdtempSync(path.join(regTmp, "tune-"));
	fs.mkdirSync(path.join(fixture, "sessions"));
	fs.writeFileSync(path.join(fixture, "settings.json"), "{}");
	const oldDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = fixture;
	const views: string[] = [], notifications: string[] = [];
	try {
		await r.extensions[0].commands.get("tune").handler("--days 7 --sessions 1", {
			hasUI: true, mode: "tui", isIdle: () => true,
			ui: { editor: async (_title: string, body: string) => { views.push(body); return "ignored viewer edits"; }, notify: (text: string) => notifications.push(text) },
		});
		assert.deepEqual(notifications, []);
		assert.equal(views.length, 1);
		assert.match(views[0], /last 7 days/);
		assert.match(views[0], /settings.json merge snippet/);
		assert.equal(fs.readFileSync(path.join(fixture, "settings.json"), "utf8"), "{}");
	} finally {
		if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldDir;
		fs.rmSync(fixture, { recursive: true, force: true });
	}
});

test("mock ExtensionAPI: non-tui mode is a no-op; tui mode installs footer + rules", async () => {
	const handlers = new Map<string, any[]>();
	const commands = new Map<string, any>();
	const pi: any = {
		on: (e: string, h: any) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
		registerCommand: (name: string, command: any) => commands.set(name, command),
	};
	const exitListeners = process.listenerCount("exit");
	(await import(pathToFileURL(entry).href)).default(pi);
	assert.equal(process.listenerCount("exit"), exitListeners, "load alone adds no process listener");
	let footer: any;
	const thinkingLabels: (string | undefined)[] = [];
	const ui: any = { setFooter: (f: any) => { footer = f; }, setEditorComponent() {}, getEditorComponent: () => "foreign", onTerminalInput: () => () => {}, notify() {},
		setHiddenThinkingLabel: (label?: string) => thinkingLabels.push(label),
	};
	const ctx: any = { mode: "print", cwd: "/tmp", ui };
	for (const h of handlers.get("session_start")!) h({}, ctx);
	assert.equal(typeof footer, "undefined");
	assert.deepEqual(thinkingLabels, []);
	ctx.mode = "tui";
	ctx.sessionManager = { getEntries: () => [] };
	ctx.getContextUsage = () => undefined;
	ctx.isIdle = () => true;
	for (const h of handlers.get("session_start")!) h({}, ctx);
	assert.equal(typeof footer, "function");
	assert.equal(process.listenerCount("exit"), exitListeners + 1);
	for (const h of handlers.get("session_start")!) h({}, ctx);
	assert.equal(process.listenerCount("exit"), exitListeners + 1, "session replacement does not accumulate listeners");
	const ed = { actionHandlers: new Map(), renderTopBorder: () => "T", renderBottomBorder: () => "B" };
	const comp = footer({ children: [ed], requestRender() {} }, {}, { getGitBranch: () => undefined, getExtensionStatuses: () => new Map() });
	const lines = comp.render(40);
	assert.equal(lines.length, 2);
	assert.notEqual(ed.renderTopBorder(), "T"); // decorated
	assert.deepEqual(thinkingLabels, [""]);
	await commands.get("tabline").handler("off", ctx);
	assert.deepEqual(thinkingLabels, ["", undefined]);
	await commands.get("tabline").handler("on", ctx);
	assert.deepEqual(thinkingLabels, ["", undefined, ""]);
	for (const h of handlers.get("session_shutdown")!) h({}, ctx);
	assert.deepEqual(thinkingLabels, ["", undefined, "", undefined]);
	assert.equal(Object.hasOwn(ed, "renderTopBorder") ? ed.renderTopBorder() : "restored", "T");
	assert.equal(process.listenerCount("exit"), exitListeners, "shutdown/reload releases process listener");
});

test("footer asks Pi for context usage once per session leaf and model", async () => {
	const { footerFactory } = await import("../src/footer.ts");
	const { S } = await import("../src/state.ts");
	let leaf: string | null = null, percent: number | null = null, calls = 0;
	const manager = { getEntries: () => [], getLeafId: () => leaf };
	const ctx = {
		sessionManager: manager,
		model: { id: "same-model", contextWindow: 1000 },
		getContextUsage() { calls++; return { percent }; },
	};
	const footer = footerFactory(ctx)({ children: [], requestRender() {} }, {}, {});
	const line = () => footer.render(80)[1].replace(/\x1b\[[\d;]+m/g, "");
	try {
		for (let i = 0; i < 100; i++) assert.match(line(), /ctx \?/);
		assert.equal(calls, 1);
		leaf = "assistant"; percent = 8.1;
		assert.match(line(), /ctx 8\.1%/);
		assert.equal(calls, 2);
		ctx.model = { id: "same-model", contextWindow: 2000 }; percent = 4.1;
		assert.match(line(), /ctx 4\.1%/);
		assert.equal(calls, 3);
		leaf = "compaction"; percent = null;
		assert.match(line(), /ctx \?/);
		leaf = "assistant"; percent = 4.1;
		assert.match(line(), /ctx 4\.1%/);
		ctx.sessionManager = { ...manager }; percent = 2.5;
		assert.match(line(), /ctx 2\.5%/);
		S.stats.dirty = true; percent = 3.5;
		assert.match(line(), /ctx 3\.5%/);
		assert.equal(calls, 7);
	} finally {
		footer.dispose();
		S.tui = undefined;
		S.stats.dirty = true;
	}
});

test("footer replacement stops its pulse and appearance listener", async () => {
	const { footerFactory } = await import("../src/footer.ts");
	const { term } = await import("../src/paint.ts");
	const { timersIdle } = await import("../src/animate.ts");
	const { S } = await import("../src/state.ts");
	const motion = term.motion;
	let subscriptions = 0;
	const tui = { children: [], requestRender() {}, onTerminalColorSchemeChange() {
		subscriptions++;
		return () => { subscriptions--; };
	} };
	const ctx = { sessionManager: { getEntries: () => [] } };
	const factory = footerFactory(ctx, [{ id: "live", line: 1, side: "left", order: 0, prio: 0,
		render: () => "live", live: () => true }]);
	const first = factory(tui, {}, {});
	let replacement: ReturnType<typeof factory> | undefined;
	try {
		term.motion = true;
		first.render(80);
		assert.equal(timersIdle(), false);
		assert.equal(subscriptions, 1);
		first.dispose();
		assert.equal(timersIdle(), true);
		assert.equal(subscriptions, 0);
		replacement = factory(tui, {}, {});
		replacement.render(80);
		first.dispose();
		assert.deepEqual(first.render(80), []);
		assert.equal(subscriptions, 1);
		assert.equal(timersIdle(), false);
	} finally {
		first.dispose();
		replacement?.dispose();
		term.motion = motion;
		S.tui = undefined;
	}
});

test("editor discovery skips the transcript after attachment and detects a replacement", async () => {
	const { attachBorders, detachBorders } = await import("../src/editor.ts");
	const { S } = await import("../src/state.ts");
	let visited = 0;
	const transcript = { children: Array.from({ length: 2000 }, () => ({ get children() { visited++; return []; } })) };
	const top = () => "original";
	const editor = () => Object.create({ renderTopBorder: top, renderBottomBorder: top }, { actionHandlers: { value: new Map() } });
	const first = editor();
	const slot = { children: [first] };
	S.tui = { children: [transcript, { children: [slot] }], requestRender() {} };
	try {
		assert.equal(attachBorders(), true);
		assert.equal(visited, 2000);
		assert.notEqual(first.renderTopBorder, top);
		visited = 0;
		for (let i = 0; i < 1000; i++) assert.equal(attachBorders(), true);
		assert.equal(visited, 0);
		const replacement = editor();
		slot.children[0] = replacement;
		assert.equal(attachBorders(), true);
		assert.notEqual(replacement.renderTopBorder, top);
		assert.equal(first.renderTopBorder, top);
		assert.equal(visited, 2000);
		slot.children.push(editor());
		assert.equal(attachBorders(true), false);
		assert.equal(replacement.renderTopBorder, top);
	} finally {
		detachBorders();
		S.tui = undefined;
	}
});

test("own editor path: TabEditor (real CustomEditor) draws our rules, pi's border when off", async () => {
	const { TabEditor } = await import("../src/editor.ts");
	const { S } = await import("../src/state.ts");
	const tui: any = { requestRender() {}, terminal: { rows: 40, columns: 80 }, children: [] };
	const id = (s: string) => s;
	const theme: any = { borderColor: id, selectList: { selectedPrefix: id, selectedText: id, description: id, scrollInfo: id, noMatch: id } };
	const e = new TabEditor(tui, theme, { matches: () => false, getKeys: () => [] } as any);
	tui.children.push(e);
	S.tui = tui;
	const on = e.render(40);
	S.enabled = false;
	const off = e.render(40);
	S.enabled = true;
	assert.equal(on.length, off.length);
	assert.notEqual(on[0], off[0]);
	assert.equal(on[0].replace(/\x1b\[[0-9;]*m/g, ""), "─".repeat(40));
});
