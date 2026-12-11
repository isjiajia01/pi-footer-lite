# pi-footer-lite → tabline

One pi extension for editor rules, the working spinner, the footer and optional next-prompt suggestions.
This repo previously held `footer-lite` and now includes the former `claude-shimmer` fork.

```
── ✶ thinking · 18s · ↓ 54 tok ────────────────────────   top rule, spinner embedded
▏ input
──────────────────────────────────────────────────────────   bottom rule
10.14_Slip ●  main                          1 peer · ● relay
Triage → Strong → Opus 5.5 · high   ctx 9.1% · ch 98.8% · out 13k · 212 tok/s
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
Tabline uses one timer during an agent run (~18 fps with motion, one tick per 120 ms without). A blocking input prompt animates for up to 30 seconds, then keeps a static `waiting for you` label until you respond. With reduced motion the label is static from the start. Pi supplies render ticks for retry, compaction, and branch summary. Rule strings are cached per width/color/background.

## Prompt suggestions

With a suggestion model configured, Tabline can show a dim next-prompt preview in the empty editor after a successful reply. The draft names one concrete next step: a check that was skipped or failed, an action the assistant offers (deleting something included, since you still read and send the draft), the option it explicitly recommends, or a commit or push to your own branch. It is left blank when the task is done, when several options are open with no recommendation, or when the next step would force-push, deploy, publish, submit to an app store, spend money or message someone. Press Tab or Right Arrow to insert the draft for editing, or Esc to dismiss it (Esc still reaches Pi, so double-Esc works as before). Typing cancels a pending request and hides any visible draft. Suggestions also work when another extension owns the editor, as long as that editor is a Pi editor; otherwise Tabline says once that they are off.

The draft is written in your language. For Chinese, Japanese and Korean, Tabline decides this itself from your latest four messages, ignoring code, links and paths, and tells the model. For Latin-script languages the model judges it from the same messages.

Set `promptSuggestions.model` to `provider/model-id` in `~/.pi/agent/supi/config.json`. A trusted project's `.pi/supi/config.json` can override it. The model must be in Pi's scoped model list. Set it to `disabled` to turn suggestions off. Tabline does not ask for thinking; for a route that thinks anyway, add provider sampling parameters next to the model, for example `"samplingParams": {"thinking": {"type": "disabled"}}` (OpenAI-compatible APIs only). Reload Pi after editing the config. Existing SuPi prompt-suggestion settings carry over when you remove its standalone extension.

Tabline sends the configured model, through Pi's model registry, your latest four text messages (the newest up to 1,500 characters, the others 400), the final 8,000 characters of the assistant's text, and a short summary of the run: tool counts, the names of edited files, test/build/lint commands with their outcome, and git commits and pushes. The request starts when the reply ends and the draft appears once the run settles. While the request is pending, a dim `generating suggestion…` sits at the right end of the empty input line (left out when the window is too narrow). A request that fails or takes longer than 8 seconds produces one warning per session, with the reason.

## Keep awake

While an agent run is active, Tabline stops macOS from sleeping, so a Mac with its screen off stays reachable (Rex, a phone). It replaces the standalone `pi-caffeinate` package: do not install both.

`/caffeinate sleep` (default) holds `caffeinate -i`: the system stays awake and the display may turn off. `/caffeinate display` also keeps the display on. `/caffeinate off` turns it off, `/caffeinate status` shows what is held. The choice lasts for the session; set `TABLINE_CAFFEINATE=sleep|display|off` to change the default.

The hold starts with the run and ends when it settles, including retries and queued continuations. A prompt that waits for you is still part of the run. It does not cover a closed lid, or work you start in another terminal. `caffeinate -w` ties it to Pi's pid, so a crash or `kill -9` cannot leave it behind. No timers and no polling: one process per run, about 5 ms to start.

## Structure and performance
See `extensions/tabline/DESIGN.md` (modules, segment model, how to add a status segment). The default universal palette adapts the spinner and rule fade to the reported terminal background. Use `TABLINE_THEME=auto|light|dark` to select a full appearance palette. See `extensions/tabline/PERFORMANCE.md` for benchmarks. Tests: `npm test` (needs pi packages resolvable).

## Use
`pi install git:github.com/isjiajia01/pi-footer-lite`, or copy `extensions/tabline/` to `~/.pi/agent/extensions/tabline/` and `/reload`.
`/tabline inspect` opens Run details. It shows the current or most recent observed run and the latest Magpie request for this session, including fallback attempts. Use the arrow keys or Page Up and Page Down to scroll. Press Esc to close. The timeline starts collecting when the extension loads.

`/tabline off` restores Pi's defaults. `/tabline on` re-enables it. Remove the folder to uninstall.

Test: `npm test` (spec sample values).

License: MIT (shimmer part derived from pi-claude-shimmer by ouzhenkun).
