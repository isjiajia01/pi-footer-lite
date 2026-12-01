/** Unit tests for the route segment: virtual models show the physical tier, groups keep the old suffix. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { effortLabel, modelLabel, route, routeName } from "../src/segments/builtin.ts";

const painter = { tone: (_tone: string, text: string) => text } as any;
const label = (modelId: string, extra: Record<string, unknown> = {}) =>
	modelLabel({ modelId, thinkingLevel: "low", ...extra } as any, painter);

test("router/std shows Triage → tier → the model that answered", () => {
    assert.equal(label("router/std"), "Triage"); // selected, no response yet
    assert.equal(label("router/std", { lastMsg: { model: "group/std" } }), "Triage → Cheap");
    assert.equal(label("router/std", { lastMsg: { model: "group/strong" } }), "Triage → Strong");
    assert.equal(label("router/std", { lastMsg: { model: "group/model-claude-sonnet" } }), "Triage → Rescue");
    assert.equal(label("router/std", { lastMsg: { model: "group/model-gpt-terra" } }), "Triage → GPT Terra"); // legacy tier ids keep their own name
});

test("a live router session is recognised by its provider, not by an id prefix", () => {
    // Pi reports the virtual model as {provider:"router", id:"std"} — no `router/` in the id.
    const live = (extra: Record<string, unknown> = {}) => label("std", { modelProvider: "router", ...extra });
    assert.equal(live(), "Triage");
    assert.equal(live({ lastMsg: { model: "group/std" } }), "Triage → Cheap");
    assert.equal(live({ lastMsg: { model: "group/std" }, routedModel: "deepseek-v4.1-flash" }), "Triage → Cheap → DeepSeek V4.1 Flash");
    assert.equal(live({ lastMsg: { model: "group/strong" }, routedModel: "gpt-6.2-sol" }), "Triage → Strong → GPT 6.2 Sol");
    assert.equal(live({ lastMsg: { model: "group/strong" }, routedModel: "claude-opus-5-5" }), "Triage → Strong → Opus 5.5");
    assert.equal(live({ routedModel: "gpt-6.2-sol" }), "Triage → GPT 6.2 Sol");
    // A physical id that reads like the tier is not repeated.
    assert.equal(live({ lastMsg: { model: "claude-opus-5-5" }, routedModel: "claude/claude-opus-5-5" }), "Triage → Opus 5.5");
});

test("only the model that answered is primary; the rest stay secondary and arrows stay label", () => {
    const tones: string[] = [];
    const spy = { tone: (t: string, x: string) => (tones.push(`${t}:${x}`), x) } as any;
    modelLabel({ modelId: "std", modelProvider: "router", lastMsg: { model: "group/strong" }, routedModel: "gpt-6.2-sol" } as any, spy);
    assert.deepEqual(tones.sort(), ["label: → ", "primary:GPT 6.2 Sol", "secondary:Strong", "secondary:Triage"]);
});

test("physical groups keep the responseModel / probe suffix", () => {
	assert.equal(label("group/std", { lastMsg: { model: "group/std", responseModel: "claude/claude-haiku-5-5" } }), "std → Haiku 5.5");
	assert.equal(label("group/std", { lastMsg: { model: "group/std" }, routedModel: "gemini-4-hydrogen" }), "std → Gemini 4 Hydrogen");
	assert.equal(label("group/model-gpt-terra"), "model-gpt-terra"); // group ids stay verbatim after `group/`
});

test("routeName strips group and model prefixes", () => {
	assert.equal(routeName("group/model-gpt-terra"), "GPT Terra");
	assert.equal(routeName("magpie/group/model-claude-sonnet"), "Sonnet");
	assert.equal(routeName("claude/claude-opus-5-5"), "Opus 5.5");
});

test("routeName tidies dashed versions and build numbers in served ids", () => {
	// Real ids the gateway serves as group members.
	assert.equal(routeName("mistral-vibe/deepseek-v4-1-flash-1017"), "DeepSeek V4.1 Flash");
	assert.equal(routeName("devin/gpt-6-2-astra"), "GPT 6.2 Astra");
	assert.equal(routeName("devin/claude-fable-5-2-fast"), "Fable 5.2 Fast");
	assert.equal(routeName("devin/gpt-6-astra-priority"), "GPT 6 Astra Priority");
	assert.equal(routeName("opencode-go/minimax-m3"), "MiniMax M3"); // no version to dot
	assert.equal(routeName("workbuddy/deepseek-v4.1-flash"), "DeepSeek V4.1 Flash"); // already dotted
});

test("routeName keeps vendor casing for bare served ids", () => {
	assert.equal(routeName("deepseek-v4.1-flash"), "DeepSeek V4.1 Flash");
	assert.equal(routeName("minimax-m3"), "MiniMax M3");
	assert.equal(routeName("glm-5.3"), "GLM 5.3");
});

test("effort shows what Pi asked for, and `asked → used` only when the gateway ran another one", () => {
    const eff = (thinkingLevel?: string, routedEffort?: string) => effortLabel({ thinkingLevel, routedEffort } as any, painter);
    assert.equal(eff("high"), "high"); // no route record yet
    assert.equal(eff("high", "high"), "high");
    assert.equal(eff("high", "HIGH"), "high"); // same level, different case
    assert.equal(eff("low", "high"), "low → high"); // DeepSeek Flash has no `low`
    assert.equal(eff(undefined, "high"), "high");
    assert.equal(eff(undefined, undefined), undefined);
});

test("the route segment appends the effort chain after the model chain", () => {
    const f = { modelId: "std", modelProvider: "router", thinkingLevel: "low", routedEffort: "high",
        lastMsg: { model: "group/std" }, routedModel: "deepseek-v4.1-flash" } as any;
    const p = { tone: (_t: string, x: string) => x, sep: " · " } as any;
    assert.equal(route.render(f, p), "Triage → Cheap → DeepSeek V4.1 Flash · low → high");
    assert.equal(route.render({ ...f, routedEffort: "low" }, p), "Triage → Cheap → DeepSeek V4.1 Flash · low");
});
