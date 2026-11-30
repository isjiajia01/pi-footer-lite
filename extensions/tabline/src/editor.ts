/**
 * Editor integration. Two paths, same rendering:
 *   1. No other extension owns the editor → we install TabEditor (a CustomEditor).
 *   2. Another extension's editor is mounted → we decorate its renderTop/BottomBorder in
 *      place and restore the original descriptors on detach (never re-run its factory).
 * Pi supplies the retry, compaction and branch summary messages. Tabline styles
 * their border text while Pi continues to own their timers and cancellation.
 */

import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { paint } from "./paint.ts";
import { bottomRule, topRule, type RuleInput } from "./rules.ts";
import { activityHead, spinnerHead } from "./spinner.ts";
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
	if (S.waitingForUserSince !== undefined) {
		return topRule(rule, activityHead({ kind: "user", text: "waiting for you" }, now - S.waitingForUserSince));
	}
	if (!S.run.active && indicator && width > 0) return fallback();
	return topRule(rule, S.run.active ? spinnerHead(S.run, now) : undefined);
}

export function renderBottom(width: number, hidden: number, fallback: () => string): string {
	return S.enabled ? bottomRule(ruleInput(width, hidden)) : fallback();
}

export class TabEditor extends CustomEditor {
	constructor(tui: any, theme: any, keybindings: any) {
		super(tui, theme, keybindings, { embedWorkingStatus: true });
	}
	override renderTopBorder(width: number, hiddenLineCount: number): string {
		return renderTop(width, hiddenLineCount, () => super.renderTopBorder(width, hiddenLineCount), (this as any).workingStatusIndicator);
	}
	override renderBottomBorder(width: number, hiddenLineCount: number): string {
		return renderBottom(width, hiddenLineCount, () => super.renderBottomBorder(width, hiddenLineCount));
	}
}

export const tabEditorFactory = (tui: any, theme: any, kb: any) => { S.tui = tui; return new TabEditor(tui, theme, kb); };

/**
 * The mounted main editor, found by duck typing (jiti module boundaries break instanceof
 * across extensions). Exactly one match or nothing: factories can be stateful (supi's later
 * calls create embedded, suggestion-less editors), so we never call them.
 */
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
	const topDesc = Object.getOwnPropertyDescriptor(editor, "renderTopBorder");
	const bottomDesc = Object.getOwnPropertyDescriptor(editor, "renderBottomBorder");
	const patchedTop = (w: number, h: number) => renderTop(w, h, () => top.call(editor, w, h), editor.workingStatusIndicator);
	const patchedBottom = (w: number, h: number) => renderBottom(w, h, () => bottom.call(editor, w, h));
	editor.renderTopBorder = patchedTop;
	editor.renderBottomBorder = patchedBottom;
	restore = () => {
		for (const [key, patched, desc] of [["renderTopBorder", patchedTop, topDesc], ["renderBottomBorder", patchedBottom, bottomDesc]] as const) {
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
