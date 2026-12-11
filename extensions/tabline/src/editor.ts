/**
 * Editor integration. Two paths, same rendering:
 *   1. No other extension owns the editor → we install TabEditor (a CustomEditor).
 *   2. Another extension's editor is mounted → we decorate its renderTop/BottomBorder in
 *      place and restore the original descriptors on detach (never re-run its factory).
 * Pi supplies the retry, compaction and branch summary messages. Tabline styles
 * their border text while Pi continues to own their timers and cancellation.
 */

import { CustomEditor, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, matchesKey, truncateToWidth, visibleWidth, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import { paint } from "./paint.ts";
import { bottomRule, topRule, type RuleInput } from "./rules.ts";
import { activityHead, animateUserWait, spinnerHead, userWaitElapsed } from "./spinner.ts";
import { redraw, S, tabColor } from "./state.ts";

const ruleInput = (width: number, hidden: number): RuleInput => ({ width, hidden, base: tabColor(), bg: S.bg, p: paint });

export function renderTop(width: number, hidden: number, fallback: () => string, indicator?: { kind?: string; message?: unknown }): string {
	if (!S.enabled) return fallback();
	const now = Date.now();
	const rule = ruleInput(width, hidden);
	const kind = indicator?.kind;
	if (kind === "retry" || kind === "compaction" || kind === "branchSummary") {
		// Pi's Loader updates this message in place during the native retry countdown.
		const text = indicator?.message;
		return typeof text === "string" && text ? topRule(rule, activityHead({ kind, text }, now)) : fallback();
	}
	const waiting = userWaitElapsed();
	if (waiting !== undefined) {
		return topRule(rule, activityHead({ kind: "user", text: "waiting for you" }, waiting, paint, animateUserWait(waiting)));
	}
	if (!S.run.active && indicator && width > 0) return fallback();
	return topRule(rule, S.run.active ? spinnerHead(S.run, now) : undefined);
}

export function renderBottom(width: number, hidden: number, fallback: () => string): string {
	return S.enabled ? bottomRule(ruleInput(width, hidden)) : fallback();
}

/** Where a prompt suggestion can be shown: Tabline's own editor or a decorated foreign one. */
export interface SuggestionTarget {
	setSuggestion(text?: string): void;
	/** A request is in flight: a dim note sits at the right end of the empty input line. */
	setPending(pending: boolean): void;
}

const PENDING_NOTE = "generating suggestion…";

/** The editor surface a suggestion needs. Pi's Editor and every CustomEditor have it. */
type SuggestionHost = {
	focused: boolean;
	readonly capturesViewportInput?: boolean;
	getText(): string;
	insertTextAtCursor(text: string): void;
	getPaddingX?(): number;
	/** Pi gives extension shortcuts the first look at every key; a draft must not take that away. */
	onExtensionShortcut?: (data: string) => boolean | undefined;
};

/** One dim, single-line draft after the cursor of an empty editor. Tab or → inserts it, Esc dismisses it. */
class SuggestionSlot implements SuggestionTarget {
	private text?: string;
	private pending = false;
	private readonly host: SuggestionHost;
	private readonly requestRender: () => void;
	private readonly onInput: () => (() => void) | undefined;

	constructor(host: SuggestionHost, requestRender: () => void, onInput: () => (() => void) | undefined) {
		this.host = host;
		this.requestRender = requestRender;
		this.onInput = onInput;
	}

	setSuggestion(text?: string): void {
		if (this.text === text) return;
		this.text = text;
		this.requestRender();
	}

	setPending(pending: boolean): void {
		if (this.pending === pending) return;
		this.pending = pending;
		this.requestRender();
	}

	private empty(): boolean {
		const host = this.host;
		return S.enabled && host.focused && !host.capturesViewportInput && host.getText() === "";
	}

	private visible(): string | undefined {
		return this.text && this.empty() ? this.text : undefined;
	}

	/** Returns true when the key was consumed by the suggestion. */
	handle(data: string): boolean {
		this.onInput()?.();
		const suggestion = this.visible();
		if (!suggestion) return false;
		if (matchesKey(data, "right") || matchesKey(data, "tab")) {
			// The shortcut has run if it claims the key; report it consumed so the editor does not run it again.
			if (this.host.onExtensionShortcut?.(data)) return true;
			this.setSuggestion();
			this.host.insertTextAtCursor(suggestion);
			return true;
		}
		// Esc hides the draft and still reaches the editor, so Pi's double-Esc keeps its timing.
		if (matchesKey(data, "escape")) this.setSuggestion();
		return false;
	}

	decorate(lines: string[], width: number): string[] {
		const suggestion = this.visible();
		const pending = !suggestion && this.pending && this.empty();
		if (!suggestion && !pending) return lines;
		const i = lines.findIndex((line) => line.includes(CURSOR_MARKER));
		if (i < 0) return lines;
		lines = lines.slice(); // an editor may cache and reuse its render result
		const cursor = lines[i].trimEnd();
		const room = width - visibleWidth(cursor) - (this.host.getPaddingX?.() ?? 0);
		if (suggestion) {
			if (room > 0) lines[i] = cursor + paint.tone("label", truncateToWidth(suggestion, room));
		} else {
			const note = visibleWidth(PENDING_NOTE);
			// Right-aligned, with at least two columns between it and the cursor; skipped when it would not fit.
			if (room >= note + 2) lines[i] = cursor + " ".repeat(room - note) + paint.tone("label", PENDING_NOTE);
		}
		return lines;
	}
}

/** Called on every key in the editor that shows suggestions; index.ts cancels a pending request here. */
let suggestionInput: (() => void) | undefined;
export function onSuggestionInput(handler?: () => void): void {
	suggestionInput = handler;
}

export class TabEditor extends CustomEditor implements SuggestionTarget {
	private readonly slot: SuggestionSlot;

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, main = false) {
		super(tui, theme, keybindings, { embedWorkingStatus: true });
		this.slot = new SuggestionSlot(this, () => this.tui.requestRender(), () => main ? suggestionInput : undefined);
	}

	setSuggestion(text?: string): void {
		this.slot.setSuggestion(text);
	}

	setPending(pending: boolean): void {
		this.slot.setPending(pending);
	}

	override handleInput(data: string): void {
		if (!this.slot.handle(data)) super.handleInput(data);
	}

	override render(width: number): string[] {
		return this.slot.decorate(super.render(width), width);
	}

	override renderTopBorder(width: number, hiddenLineCount: number): string {
		return renderTop(width, hiddenLineCount, () => super.renderTopBorder(width, hiddenLineCount), (this as any).workingStatusIndicator);
	}
	override renderBottomBorder(width: number, hiddenLineCount: number): string {
		return renderBottom(width, hiddenLineCount, () => super.renderBottomBorder(width, hiddenLineCount));
	}
}

/** Find the mounted main editor by shape across jiti boundaries, without calling any factories. */
type EditorMount = { editor: any; path: any[] };

function findEditorMount(tui: any): EditorMount | undefined {
	let found: EditorMount | undefined;
	let ambiguous = false;
	const path: any[] = [];
	const visit = (node: any) => {
		if (node?.actionHandlers instanceof Map && typeof node.renderTopBorder === "function" && typeof node.renderBottomBorder === "function") {
			if (found) ambiguous = true;
			else found = { editor: node, path: [...path, node] };
			return;
		}
		const children = node?.children;
		if (!Array.isArray(children)) return;
		path.push(node);
		for (const child of children) {
			visit(child);
			if (ambiguous) break;
		}
		path.pop();
	};
	visit(tui);
	return ambiguous ? undefined : found;
}

let mount: EditorMount | undefined;
let restore: (() => void) | undefined;
let foreignSlot: SuggestionSlot | undefined;

const canSuggest = (editor: any): boolean =>
	typeof editor.getText === "function" && typeof editor.insertTextAtCursor === "function"
	&& typeof editor.handleInput === "function" && typeof editor.render === "function";

/** Tabline's own main editor when it is mounted, otherwise the decorated editor another extension mounted. */
export function suggestionTarget(own?: TabEditor): SuggestionTarget | undefined {
	return own ?? foreignSlot;
}

/** Check the editor's ancestors on ordinary frames, and rediscover after a remount. */
export function attachBorders(refresh = false): boolean {
	if (!refresh && mount && mount.path[0] === S.tui) {
		const path = mount.path;
		if (path.every((node, i) => i === 0 || path[i - 1].children?.includes(node))) return true;
	}
	const next = findEditorMount(S.tui);
	if (next && next.editor === mount?.editor) { mount = next; return true; }
	detachBorders();
	mount = next;
	const editor = next?.editor;
	if (!editor || editor instanceof TabEditor) return !!editor;
	const top = editor.renderTopBorder, bottom = editor.renderBottomBorder;
	const patches: Array<[string, unknown]> = [
		["renderTopBorder", (w: number, h: number) => renderTop(w, h, () => top.call(editor, w, h), editor.workingStatusIndicator)],
		["renderBottomBorder", (w: number, h: number) => renderBottom(w, h, () => bottom.call(editor, w, h))],
	];
	if (canSuggest(editor)) {
		const slot = new SuggestionSlot(editor, () => S.tui?.requestRender?.(), () => suggestionInput);
		const handleInput = editor.handleInput, render = editor.render;
		patches.push(
			["handleInput", (data: string) => { if (!slot.handle(data)) handleInput.call(editor, data); }],
			["render", (width: number) => slot.decorate(render.call(editor, width), width)],
		);
		foreignSlot = slot;
	}
	const saved = patches.map(([key, patched]) => [key, patched, Object.getOwnPropertyDescriptor(editor, key)] as const);
	for (const [key, patched] of patches) editor[key] = patched;
	restore = () => {
		foreignSlot = undefined;
		for (const [key, patched, desc] of saved) {
			if (editor[key] !== patched) continue; // someone re-patched after us: leave theirs
			if (desc) Object.defineProperty(editor, key, desc);
			else delete editor[key];
		}
	};
	editor.invalidate?.();
	redraw();
	return true;
}

export function detachBorders(): void {
	restore?.();
	restore = undefined;
	mount = undefined;
}
