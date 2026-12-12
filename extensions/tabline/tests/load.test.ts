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
process.env.TABLINE_CAFFEINATE = "off"; // tests must not start a real caffeinate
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
		for (let i = 0; i < 100; i++) assert.match(line(), /(?:ctx|\uf2db) \?/);
		assert.equal(calls, 1);
		leaf = "assistant"; percent = 8.1;
		assert.match(line(), /(?:ctx|\uf2db) 8\.1%/);
		assert.equal(calls, 2);
		ctx.model = { id: "same-model", contextWindow: 2000 }; percent = 4.1;
		assert.match(line(), /(?:ctx|\uf2db) 4\.1%/);
		assert.equal(calls, 3);
		leaf = "compaction"; percent = null;
		assert.match(line(), /(?:ctx|\uf2db) \?/);
		leaf = "assistant"; percent = 4.1;
		assert.match(line(), /(?:ctx|\uf2db) 4\.1%/);
		ctx.sessionManager = { ...manager }; percent = 2.5;
		assert.match(line(), /(?:ctx|\uf2db) 2\.5%/);
		S.stats.dirty = true; percent = 3.5;
		assert.match(line(), /(?:ctx|\uf2db) 3\.5%/);
		assert.equal(calls, 7);
	} finally {
		footer.dispose();
		S.tui = undefined;
		S.stats.dirty = true;
	}
});

test("a live status pulses for at most PULSE_LIMIT_MS, then holds still until it goes quiet", async () => {
	const { pulse, timersIdle, PULSE_LIMIT_MS } = await import("../src/animate.ts");
	const { term } = await import("../src/paint.ts");
	const motion = term.motion;
	try {
		term.motion = true;
		pulse(true, 0);
		assert.equal(timersIdle(), false);
		pulse(true, PULSE_LIMIT_MS - 1);
		assert.equal(timersIdle(), false);
		pulse(true, PULSE_LIMIT_MS);
		assert.equal(timersIdle(), true);
		pulse(true, PULSE_LIMIT_MS + 5_000);
		assert.equal(timersIdle(), true, "an expired pulse does not restart while the status stays live");
		pulse(false);
		pulse(true, PULSE_LIMIT_MS + 6_000);
		assert.equal(timersIdle(), false, "a new live stretch pulses again");
	} finally {
		pulse(false);
		term.motion = motion;
	}
});

test("Pi's regular TUI mode gets half the animation frame rate", async () => {
	const { frameMs, FRAME_MS, REGULAR_FRAME_MS } = await import("../src/spinner.ts");
	const { term } = await import("../src/paint.ts");
	const motion = term.motion;
	try {
		term.motion = true;
		assert.equal(frameMs("fullscreen"), FRAME_MS);
		assert.equal(frameMs("regular"), REGULAR_FRAME_MS);
		assert.equal(REGULAR_FRAME_MS, FRAME_MS * 2);
	} finally {
		term.motion = motion;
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

test("a foreign editor shows suggestions through the decoration and gets its methods back on detach", async () => {
	const { attachBorders, detachBorders, onSuggestionInput, suggestionTarget } = await import("../src/editor.ts");
	const { S } = await import("../src/state.ts");
	const { CURSOR_MARKER } = await import("@earendil-works/pi-tui");
	let text = "";
	const seen: string[] = [];
	let inputs = 0;
	let shortcuts = 0;
	let claimRight = false;
	const cached = [`> ${CURSOR_MARKER}`];
	const proto = {
		renderTopBorder: () => "top", renderBottomBorder: () => "bottom",
		getText: () => text, insertTextAtCursor: (value: string) => { text += value; },
		// Like CustomEditor: extension shortcuts first, then the editor itself.
		handleInput(this: any, data: string) { if (this.onExtensionShortcut?.(data)) return; seen.push(data); },
		onExtensionShortcut: (data: string) => { shortcuts++; return claimRight && data === "\x1b[C"; },
		render: () => cached,
	};
	const foreign: any = Object.create(proto, { actionHandlers: { value: new Map() }, focused: { value: true, writable: true } });
	S.tui = { children: [foreign], requestRender() {} };
	onSuggestionInput(() => { inputs++; });
	try {
		assert.equal(attachBorders(true), true);
		const target = suggestionTarget();
		assert.ok(target);
		target.setSuggestion("跑一下测试");
		assert.match(foreign.render(40)[0], /跑一下测试/u);
		assert.equal(cached[0], `> ${CURSOR_MARKER}`, "the editor's own (possibly cached) lines are not mutated");
		claimRight = true;
		shortcuts = 0;
		foreign.handleInput("\x1b[C");
		assert.equal(text, "", "an extension shortcut on → wins over the draft");
		assert.equal(shortcuts, 1, "and runs once");
		claimRight = false;
		foreign.handleInput("\x1b");
		assert.deepEqual(seen, ["\x1b"], "Esc reaches the foreign editor");
		assert.doesNotMatch(foreign.render(40)[0], /跑一下测试/u);
		target.setSuggestion("跑一下测试");
		foreign.handleInput("\t");
		assert.equal(text, "跑一下测试");
		assert.deepEqual(seen, ["\x1b"], "Tab was consumed by the suggestion");
		assert.equal(inputs, 3);
		detachBorders();
		assert.equal(suggestionTarget(), undefined);
		assert.equal(foreign.handleInput, proto.handleInput);
		assert.equal(foreign.render, proto.render);
	} finally {
		onSuggestionInput();
		detachBorders();
		S.tui = undefined;
	}
});

test("suggestion language is decided locally and the run summary keeps the latest outcomes", async () => {
	const { replyLanguage, summarizeRun } = await import("../src/suggestions.ts");
	assert.equal(replyLanguage(["你看看目前我们这个tabline里边的那个回复suggestion"]), "Chinese");
	assert.equal(replyLanguage(["全部完成", "run `npm test` in /repo/src/index.ts please", "提交。"]), "Chinese");
	assert.equal(replyLanguage(["Please fix the build", "继续"]), "Chinese", "the newest message breaks a tie");
	assert.equal(replyLanguage(["继续", "Please fix the build"]), undefined, "Latin script is left to the model");
	assert.equal(replyLanguage(["テストを実行して"]), "Japanese");
	assert.equal(replyLanguage(["테스트 실행해줘"]), "Korean");
	assert.equal(replyLanguage([]), undefined);
	assert.equal(summarizeRun([{ role: "assistant", content: [{ type: "text", text: "hi" }] }]), undefined);
	const call = (id: string, command: string) => ({ type: "toolCall", id, name: "bash", arguments: { command } });
	const summary = summarizeRun([
		{ role: "assistant", content: [call("1", "npm test"), call("2", "FOO=1 npm test > out.txt"), call("3", "ls"), call("4", "git status")] },
		{ role: "toolResult", toolCallId: "1", isError: true },
	]);
	assert.deepEqual(summary, { tools: "bash×4", checks: ["npm test → failed", "npm test → ok"], failedCalls: 1 });
	const outcomes = (command: string, isError: boolean) => {
		const result = summarizeRun([
			{ role: "assistant", content: [call("x", command)] },
			{ role: "toolResult", toolCallId: "x", isError },
		]);
		return [...(result?.checks ?? []), ...(result?.git ?? [])];
	};
	assert.deepEqual(outcomes(`git commit -m "fix && npm test" && git push`, false), ["commit ok", "push ok"], "quoted text is not a command");
	assert.deepEqual(outcomes("npm test && git push", true), ["npm test → outcome unknown", "push outcome unknown"], "a failed chain does not blame the test");
	assert.deepEqual(outcomes("cd /repo && npm test", true), ["npm test → failed"], "setup before the test cannot be the failure");
	assert.deepEqual(outcomes("npm test 2>&1 | tail -20", false), ["npm test → outcome unknown"], "a pipe hides the exit status");
	assert.deepEqual(outcomes("npm test; echo done", false), ["npm test → outcome unknown"]);
	assert.deepEqual(outcomes("cat <<'EOF' > notes.md\nnpm test\nEOF\ngit -c user.name=x commit -m y", false), ["commit ok"], "heredoc bodies are not commands");
});

test("the suggestion timeout settles a stream that ignores abort and says why", async (t) => {
	const { createPromptSuggestions } = await import("../src/suggestions.ts");
	const agentDir = fs.mkdtempSync(path.join(regTmp, "suggest-timeout-"));
	fs.mkdirSync(path.join(agentDir, "supi"));
	fs.writeFileSync(path.join(agentDir, "supi", "config.json"), '{"promptSuggestions":{"model":"test/slow"}}');
	const oldDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const notices: string[] = [];
	const shown: Array<string | undefined> = [];
	const pending: boolean[] = [];
	let finishStream: (value: unknown) => void = () => {};
	const ctx: any = {
		cwd: agentDir, isProjectTrusted: () => false,
		sessionManager: { getSessionId: () => "s", getBranch: () => [] },
		scopedModels: [{ model: { provider: "test", id: "slow", api: "openai-completions" } }],
		// Never settles on abort, like a stuck stream.
		modelRegistry: { streamSimple: () => ({ result: () => new Promise(resolve => { finishStream = resolve; }) }) },
		ui: { getEditorText: () => "", notify: (message: string) => { notices.push(message); } },
	};
	const target = { setSuggestion: (text?: string) => { shown.push(text); }, setPending: (on: boolean) => { pending.push(on); } };
	try {
		const suggestions = createPromptSuggestions();
		suggestions.configure(ctx);
		void suggestions.start(ctx, target, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done. Run the tests?" }] } as any);
		suggestions.release(ctx);
		assert.deepEqual(pending, [true]);
		t.mock.timers.tick(8_000);
		assert.deepEqual(pending, [true, false], "the note goes away at the deadline");
		assert.deepEqual(notices, ["Prompt suggestions (test/slow): no answer within 8s."]);
		finishStream({ stopReason: "stop", content: [{ type: "text", text: "Late draft" }] });
		await new Promise(setImmediate);
		assert.deepEqual(shown, [], "a late answer is ignored");
	} finally {
		if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldDir;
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

test("built-in suggestions use the settled reply and stay in the main editor", async () => {
	const agentDir = fs.mkdtempSync(path.join(regTmp, "suggestions-"));
	fs.mkdirSync(path.join(agentDir, "supi"));
	fs.writeFileSync(path.join(agentDir, "supi", "config.json"), '{"promptSuggestions":{"model":"test/flash"}}');
	const pkg = fs.realpathSync(path.join(here, "..", "..", "..", "node_modules", "@earendil-works", "pi-coding-agent"));
	const loader = await import(pathToFileURL(path.join(pkg, "dist", "core", "extensions", "loader.js")).href);
	const { visibleWidth } = await import("@earendil-works/pi-tui");
	const { extensions, errors } = await loader.loadExtensions([entry], here);
	assert.deepEqual(errors, []);
	const oldDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const model = { provider: "test", id: "flash", api: "openai-completions" };
	const tui = { children: [] as any[], terminal: { rows: 40, columns: 80 }, requestRender() {} };
	const id = (text: string) => text;
	const theme = { borderColor: id, selectList: { selectedPrefix: id, selectedText: id, description: id, scrollInfo: id, noMatch: id } };
	const keys = { matches: (data: string, action: string) => action === "app.interrupt" && data === "\x1b", getKeys: () => [] };
	let factory: any;
	let editor: any;
	let submits = 0;
	let escapes = 0;
	const notices: string[] = [];
	let requests = 0;
	let sent: unknown;
	let samplingParams: unknown;
	let signal: AbortSignal | undefined;
	let configuredModel: unknown;
	let resolve: (value: unknown) => void = () => {};
	const ctx = {
		mode: "tui", cwd: agentDir, isProjectTrusted: () => false,
		sessionManager: {
			getSessionId: () => "test-session", getEntries: () => [],
			getBranch: () => [
				{ type: "message", message: { role: "user", content: "Weiter mit Punkt 2" } },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Antwort" }] } },
				{ type: "custom", customType: "x" },
				{ type: "message", message: { role: "user", content: [{ type: "text", text: "能把这个逻辑链弄得清楚点吗" }, { type: "image", data: "…" }] } },
				{ type: "message", message: { role: "user", content: `你看看${"长".repeat(400)}` } },
				{ type: "message", message: { role: "user", content: "   " } },
			],
		},
		scopedModels: [{ model }],
		modelRegistry: { streamSimple(requested: unknown, body: any, options: any) {
			requests++;
			configuredModel = requested;
			sent = JSON.parse(body.messages[0].content[0].text);
			samplingParams = options.samplingParams;
			signal = options.signal;
			return { result: () => new Promise(resolveResult => { resolve = resolveResult; }) };
		} },
		ui: {
			setFooter() {}, notify: (message: string) => { notices.push(message); }, onTerminalInput: () => () => {},
			getEditorComponent: () => factory,
			getEditorText: () => editor.getText(),
			setStatus() {},
			setEditorComponent(next: any) {
				factory = next;
				if (!next) return;
				editor = next(tui, theme, keys);
				editor.focused = true;
				editor.onSubmit = () => { submits++; };
				editor.onEscape = () => { escapes++; };
				tui.children = [editor];
			},
		},
	};
	const emit = async (type: string, event = {}) => {
		for (const handler of extensions[0].handlers.get(type) ?? []) await handler(event, ctx);
	};
	const reply = { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "private" }, { type: "text", text: `Drop${"x".repeat(8_000)}@file` }] };
	const settle = async () => {
		await emit("agent_end", { messages: [reply] });
		await emit("agent_settled", { aborted: false });
	};
	const deliverResult = async (result: unknown) => {
		resolve(result);
		await new Promise(setImmediate);
	};
	const deliver = (text: string) => deliverResult({ stopReason: "stop", content: [{ type: "text", text }] });
	try {
		await emit("session_start");
		await settle();
		assert.equal(configuredModel, model);
		assert.equal(samplingParams, undefined);
		assert.deepEqual(sent, {
			userMessages: ["Weiter mit Punkt 2", "能把这个逻辑链弄得清楚点吗", `你看看${"长".repeat(400)}`],
			replyLanguage: "Chinese",
			assistantReply: `${"x".repeat(2_995)}\u200B@file`,
		});
		const preview = () => editor.render(40).join("\n");
		assert.match(preview(), /generating suggestion…/u, "the pending note sits in the empty input line");
		assert.ok(editor.render(40).every((line: string) => visibleWidth(line) <= 40));
		assert.doesNotMatch(editor.render(20).join("\n"), /generating/u, "the note is dropped when it does not fit");
		const embedded = factory(tui, theme, keys);
		embedded.focused = true;
		embedded.handleInput("x");
		assert.equal(signal?.aborted, false, "embedded editors do not own suggestions");
		await deliver("\x1b[31m“直接继续，跑一下测试”\x1b[0m");
		assert.doesNotMatch(preview(), /generating suggestion…/u);
		assert.match(preview(), /直接继续/u);
		assert.ok(editor.render(12).every((line: string) => visibleWidth(line) <= 12));
		assert.equal(editor.getText(), "");
		editor.setText("draft");
		assert.doesNotMatch(preview(), /直接继续/u);
		editor.setText("");
		assert.match(preview(), /直接继续/u);
		editor.handleInput("\t");
		assert.equal(editor.getText(), "直接继续，跑一下测试");
		assert.equal(submits, 0);
		editor.setText("");
		await settle();
		await deliver("Dismiss me");
		editor.handleInput("\x1b");
		assert.doesNotMatch(preview(), /Dismiss me/u);
		assert.equal(escapes, 1, "Esc still reaches Pi, so its double-Esc timing is unchanged");
		await settle();
		editor.handleInput("x");
		assert.equal(signal?.aborted, true);
		assert.doesNotMatch(preview(), /generating suggestion…/u);
		await deliver("Stale suggestion");
		editor.setText("");
		assert.doesNotMatch(preview(), /Stale suggestion/u);
		// No action is filtered after generation: the user reads and sends every draft.
		for (const safe of ["Run the release tests.", "提交并推送。", "Delete customer records", "删掉旧分支 feature-x。",
			"git reset --hard origin/main", "Force-push main", "Deploy production", "发布 1.2 版本"]) {
			await settle();
			await deliver(safe);
			assert.match(preview(), new RegExp(safe.replace(/[.]/g, "\\.")), `safe draft was rejected: ${safe}`);
			editor.handleInput("\x1b");
		}
		await settle();
		await deliver("Use the right arrow");
		editor.handleInput("\x1b[C");
		assert.equal(editor.getText(), "Use the right arrow");
		editor.setText("");
		await settle();
		await emit("session_tree");
		assert.equal(signal?.aborted, true);
		await deliver("Wrong branch");
		assert.doesNotMatch(preview(), /Wrong branch/u);
		for (const invalid of ["NO_SUGGESTION", "建议：跑测试", "Run the first test.\nRun the second test.", "中".repeat(61)]) {
			await settle();
			await deliver(invalid);
			editor.handleInput("\t");
			assert.equal(editor.getText(), "", `invalid draft was displayed: ${invalid}`);
		}
		// The request starts at agent_end; an aborted run cancels it before anything shows.
		await emit("agent_end", { messages: [reply] });
		await emit("agent_settled", { aborted: true });
		assert.equal(signal?.aborted, true);
		await deliver("Aborted draft");
		assert.doesNotMatch(preview(), /Aborted draft/u);

		// A draft that arrives before the run settles waits for agent_settled.
		await emit("agent_end", { messages: [reply] });
		await deliver("Early draft");
		assert.doesNotMatch(preview(), /Early draft/u);
		await emit("agent_settled", { aborted: false });
		assert.match(preview(), /Early draft/u);
		editor.handleInput("\x1b");

		// The run summary tells the model what was changed, checked and committed.
		const run = [
			{ role: "user", content: "改一下" },
			{ role: "assistant", stopReason: "toolUse", content: [
				{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "/repo/src/a.ts" } },
				{ type: "toolCall", id: "e2", name: "edit", arguments: { path: "/repo/src/b.ts" } },
				{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "cd /repo && timeout 300 npm test 2>&1 | tail" } },
				{ type: "toolCall", id: "b2", name: "bash", arguments: { command: "git -C /repo commit -m x && git push" } },
			] },
			{ role: "toolResult", toolCallId: "b1", toolName: "bash", isError: true, content: [] },
			{ role: "toolResult", toolCallId: "b2", toolName: "bash", isError: false, content: [] },
			reply,
		];
		await emit("agent_end", { messages: run });
		assert.deepEqual((sent as any).runSummary, {
			tools: "edit×2, bash×2", filesChanged: ["a.ts", "b.ts"], checks: ["npm test → outcome unknown"], git: ["commit ok", "push ok"], failedCalls: 1,
		});
		await emit("agent_settled", { aborted: false });

		// Failures say why, once per session until a request succeeds.
		await deliverResult({ stopReason: "error", errorMessage: "upstream 502", content: [] });
		await settle();
		await deliverResult({ stopReason: "error", errorMessage: "again", content: [] });
		assert.deepEqual(notices.filter(n => n.startsWith("Prompt suggestions")), ["Prompt suggestions (test/flash): request failed: upstream 502"]);

		const beforeMissingModel = requests;
		ctx.scopedModels.length = 0;
		await settle();
		assert.equal(requests, beforeMissingModel);

		// Thinking is switched off through config, not by recognising one model ID.
		await emit("session_shutdown");
		const flash = { provider: "magpie", id: "auto/deepseek-v4.1-flash", api: "openai-completions" };
		ctx.scopedModels = [{ model: flash }];
		fs.writeFileSync(path.join(agentDir, "supi", "config.json"), '{"promptSuggestions":{"model":"magpie/auto/deepseek-v4.1-flash"}}');
		await emit("session_start");
		await settle();
		assert.equal(configuredModel, flash);
		assert.equal(samplingParams, undefined);
		await deliver("NO_SUGGESTION");
		await emit("session_shutdown");
		fs.writeFileSync(path.join(agentDir, "supi", "config.json"), '{"promptSuggestions":{"model":"magpie/auto/deepseek-v4.1-flash","samplingParams":{"thinking":{"type":"disabled"}}}}');
		await emit("session_start");
		await settle();
		assert.deepEqual(samplingParams, { thinking: { type: "disabled" } });
		await deliver("NO_SUGGESTION");
	} finally {
		await emit("session_shutdown");
		if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldDir;
	}
});
