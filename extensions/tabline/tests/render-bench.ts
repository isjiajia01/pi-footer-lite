import { performance } from "node:perf_hooks";
/**
 * Pi's own render cost per animation frame, with the real TuiAltScreen / TuiMainScreen and Pi's chat viewport
 * layout, a mock terminal and N turns of transcript (user box, markdown reply with code, tool block).
 *   node tests/render-bench.ts fullscreen|regular
 * Pi's default is fullscreen. Not part of `npm test`; numbers are in PERFORMANCE.md.
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const base = pathToFileURL(path.join(here, "..", "..", "..", "node_modules", "@earendil-works") + "/").href;
const tui = await import(base + "pi-tui/dist/index.js");
const { createChatViewport } = await import(base + "pi-coding-agent/dist/modes/interactive/chat-viewport.js");
const { Container, Markdown, Text, Box, TuiAltScreen, TuiMainScreen } = tui;
const mode = process.argv[2] ?? "fullscreen";
const id = s => s;
const mdTheme = { heading: id, link: id, linkUrl: id, code: id, codeBlock: id, codeBlockBorder: id, quote: id, quoteBorder: id, hr: id, listBullet: id, bold: id, italic: id, strikethrough: id, underline: id };
const COLS = 140, ROWS = 45;
let bytes = 0;
const terminal = {
  start() {}, stop() {}, drainInput: async () => {}, write(d) { bytes += d.length; }, moveBy() {}, hideCursor() {}, showCursor() {},
  clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  get columns() { return COLS; }, get rows() { return ROWS; }, get kittyProtocolActive() { return false; },
};
const assistantText = i => `Here is the result for step ${i}. The change touches **three files** and keeps the old behaviour behind a flag.\n\n- first point about \`parse()\` and its edge cases\n- second point about the cache key and \`invalidate()\`\n- third point with a [link](https://example.com/${i})\n\n\`\`\`ts\nexport function step${i}(input: string): number {\n  const parts = input.split(",");\n  return parts.reduce((sum, part) => sum + Number(part), 0);\n}\n\`\`\`\n\nNext I will run the tests and report back; 中文说明也会出现在这里，用来覆盖宽字符的情况。`;
function build(turns) {
  const t = mode === "fullscreen"
    ? new TuiAltScreen(terminal, false, undefined, { searchMatchStyle: id, searchCurrentMatchStyle: id, searchNavigationButtonStyle: id, scrollToEndIndicator: () => " ↓ ", openUrl() {}, copySelection: async () => true, wheelScrollLines: "auto" })
    : new TuiMainScreen(terminal, false, undefined);
  const document = new Container(), pending = new Container(), status = new Container(), above = new Container(), editor = new Container(), below = new Container(), footer = new Container();
  let last;
  for (let i = 0; i < turns; i++) {
    const user = new Box(1, 1, id); user.addChild(new Text(`user message ${i}: please look at this and fix the thing`, 0, 0)); document.addChild(user);
    last = new Markdown(assistantText(i), 1, 0, mdTheme); document.addChild(last);
    document.addChild(new Text("● bash  npm test\n  ✔ 12 passed\n  ✔ 3 skipped\n  elapsed 1.2s", 1, 0));
  }
  const rule = new Text("── ✶ thinking · 18s ──", 0, 0), top = new Text("", 0, 0);
  editor.addChild(rule); editor.addChild(new Text("▏ type here", 0, 0)); editor.addChild(new Text("──────────", 0, 0));
  footer.addChild(new Text("tabline ● main\nTriage → Strong · high   ctx 9.1%", 0, 0));
  for (const c of [document, pending, status, above, editor, below, footer]) t.addChild(c);
  if (mode === "fullscreen") { const v = createChatViewport({ document, pendingMessages: pending, status, widgetsAbove: above, editor, widgetsBelow: below, footer, scrollbar: "auto" }); t.setLayoutRoot(v.root); }
  t.start();
  return { t, rule, last, assistantText };
}
const q = (a, p) => a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))];
const stat = a => ({ p50: +q(a, .5).toFixed(3), p95: +q(a, .95).toFixed(3), max: +Math.max(...a).toFixed(3) });
function frames(label, { t, rule }, change, n = 300) {
  for (let i = 0; i < 30; i++) { change(i); t.renderNow(); }
  const ms = []; bytes = 0;
  for (let i = 0; i < n; i++) { change(1000 + i); const s = performance.now(); t.renderNow(); ms.push(performance.now() - s); }
  return { label, ms: stat(ms), bytesPerFrame: Math.round(bytes / n) };
}
const out = [];
for (const turns of [20, 200, 1000, 3000]) {
  const env = build(turns);
  const { t, rule, last } = env;
  const animate = i => rule.setText(`── ${["✶", "✸", "✹", "✺"][i % 4]} thinking · ${i % 60}s ──${"─".repeat(i % 7)}`);
  const noChange = () => {};
  let grown = last ? "" : "";
  let k = 0;
  const stream = i => { last.setText(assistantText(turns - 1) + " token".repeat(++k % 200)); animate(i); };
  const row = { turns, components: turns * 3 };
  row.animationOnly = frames("animation tick (one rule line changes)", env, animate);
  row.noChange = frames("nothing changed", env, noChange);
  row.streaming = frames("streaming: last message grows + animation", env, stream);
  out.push(row); t.stop?.();
}
console.log(JSON.stringify({ mode, cols: COLS, rows: ROWS, results: out }, null, 1));
process.exit(0);
