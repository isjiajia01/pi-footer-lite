# pi-footer-lite → tabline

One pi extension that replaces the editor rules, the working spinner and the footer
(this repo previously held `footer-lite`; it now also contains the former `claude-shimmer` fork).

```
── ✶ thinking · 18s · ↓ 54 tok ────────────────────────   top rule, spinner embedded
▏ input
──────────────────────────────────────────────────────────   bottom rule
10.14_Slip ●  main                          1 peer · ● relay
std · low         ctx 9.1% · ch 98.8% · out 13k · 212 tok/s
```

## Color rules
- Hierarchy is gray only (4 steps, cool tint). Separators `·` and failed-focus rules are near-background.
- **Tab identity color** — one of 6 equal-lightness hues, hashed from the git root so a project keeps its color; avoids clashes with other open pi tabs (registry in `$TMPDIR/pi-tabline`). Used only for the rules and the dot after the project name. Focus changes fade over 140 ms (needs terminal focus reporting).
- **Activity** — the top rule shows when Pi is waiting for a response, receiving thinking or text, preparing a tool call, executing a named tool, or waiting for you. Each activity has its own single-column animation from [cli-spinners](https://github.com/sindresorhus/cli-spinners). A coral highlight sweeps across the activity text. Pi supplies the retry countdown, compaction reason, and branch summary messages.
- **Semantic** green/amber/red — relay dot, `ctx` ≥60/85 %, `ch` <50/20 %. Reconnecting dot breathes.
- Rules fade from the identity color to the real terminal background (OSC 11) in OKLab.
- All color math is OKLab/OKLCH; tokens live in `extensions/tabline/src/color.ts`.

Fallbacks: truecolor → 256 (3-step rule, static glyph) → 16 → `NO_COLOR`. `NO_MOTION=1` / `REDUCE_MOTION=1` or non-TTY uses a static spinner glyph and live status text. Set `PI_NERD_FONT=1|0` to force the branch icon (auto on Ghostty/WezTerm/iTerm/kitty).

## Cost
Tabline uses one timer during an agent run or an animated input prompt (~18 fps with motion, 120 ms without). Pi supplies render ticks for retry, compaction, and branch summary. Rule strings are cached per width/color/background.

## Structure and performance
See `extensions/tabline/DESIGN.md` (modules, segment model, how to add a status segment). The default universal palette adapts the spinner and rule fade to the reported terminal background. Use `TABLINE_THEME=auto|light|dark` to select a full appearance palette. See `extensions/tabline/PERFORMANCE.md` for benchmarks. Tests: `npm test` (needs pi packages resolvable).

## Use
`pi install git:github.com/isjiajia01/pi-footer-lite`, or copy `extensions/tabline/` to `~/.pi/agent/extensions/tabline/` and `/reload`.
`/tabline inspect` opens Run details. It shows the current or most recent observed run and the latest Magpie request for this session, including fallback attempts. Use the arrow keys or Page Up and Page Down to scroll. Press Esc to close. The timeline starts collecting when the extension loads.

`/tabline off` restores Pi's defaults. `/tabline on` re-enables it. Remove the folder to uninstall.

Test: `npm test` (spec sample values).

License: MIT (shimmer part derived from pi-claude-shimmer by ouzhenkun).
