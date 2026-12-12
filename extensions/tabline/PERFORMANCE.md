# Tabline performance pass (2026-10-24)

Baseline: `1e399c4`. Same Node v26.7.0 machine, headless mocked TUI, five batches per render case.
40 cases cover dark/light × motion/truecolor/256/16/none × 40/80/160/240 columns.
Raw output: `benchmarks/before.json`, `after.json`. Reproduce with
`node --expose-gc tests/benchmark.ts result.json`. The mock surfaces follow `tests/harness.ts`.
These numbers measure Tabline CPU work, not whole-Pi CPU usage or terminal drawing latency.

## Implemented, ranked

| Change | Evidence before → after | Behavior/risk |
|---|---|---|
| Skip unnecessary footer truncation when the painted line fits; cache composed plain rules | Representative full footer + two editor rules at 120 columns: **61.67 → 7.82 µs/frame** (87% less). Estimated temporary allocations **64.7 → 20.6 KB/frame** (68% less). | A cached width check bypasses pi's expensive ANSI/grapheme traversal for fitting lines. Pinned overflow still uses original truncation. Plain-rule cache weakly keys existing bounded escape arrays. Exact strings unchanged. |
| Move focus-in appearance checks off the input thread, coalesce bursts | Old auto check: **13.87 ms blocking per call**. Ten rapid new refresh calls: **2.71 ms total synchronous work**, versus ~139 ms before; one subprocess remains in flight, one trailing refresh maximum per burst. | The OS query still takes ~13–14 ms, now asynchronously. Initial attach deliberately stays synchronous (~14 ms) to avoid a wrong-color first frame. Stale/coalesced/detached responses are suppressed; explicit overrides apply immediately. |
| Scope process exit listener to installed TUI lifecycle | Previously extension load added one retained `exit` closure per reload; now loading adds 0, install owns 1, repeated session start stays 1, shutdown returns to 0. | Does not alter rendering. Abnormal process-exit cleanup remains installed for a running TUI session. Tested listener counts. |

160-column footer + rules + spinner, median µs/frame:

| Mode | Dark before → after | Light before → after |
|---|---:|---:|
| Truecolor, no motion | 122.3 → 9.0 | 123.1 → 9.0 |
| Truecolor + shimmer/pulse | 128.8 → 11.6 | 130.7 → 11.4 |
| 256 | 120.4 → 7.3 | 122.6 → 7.1 |
| 16 | 116.3 → 6.4 | 121.8 → 6.2 |
| No color | 34.0 → 4.9 | 33.7 → 4.8 |

V8 HeapProfiler used 16KiB statistical sampling including objects collected during the sample.
The byte estimates are allocation pressure, **not exact allocation counts**. Retained heap delta
across 5,000 frames was ~1.09MB before / ~0.32MB after, including profiler bookkeeping and cache
warmup; this is not proof of a leak or a steady-state retained-memory budget.

## Second pass (2026-11-28): the real allocation spend was the rules, not the shimmer

Baseline: `b73127bd` (the tabline probe fix). Same harness and machine, `node --expose-gc
tests/benchmark.ts`. Attribution used one HeapProfiler run whose nodes were bucketed by call
frame, so the table below is *where* the ~20 KB/frame went, not a guess.

| Change | Evidence | Behavior/risk |
|---|---|---|
| Cache a rule's dash text per (escape array, from, to); skip the copy-sort when segments already ascend | `composeRule` **5114 → 243 B/frame**; full frame **7.76 → 4.53 µs**, allocations **21.0 → 9.3 KB/frame**, 5,000-frame retained heap **423 → 83 KB** | Dash text depends only on the cached escape array and the column range, and a label keeps its range for whole seconds, so a frame is usually two cache hits. Bounded to 96 ranges per escape array; unsorted segment input still composes left to right (tested). Exact strings unchanged (golden). |
| Compare the rule tuple by value instead of building a cache key | `ruleSeqs` allocation disappears from the profile (656 B/frame) | Same array returned for the same width/color/background/mode; theme mutation still misses the cache. |
| Recycle footer `Piece` objects; report `exact` from `layout()` so the caller skips its own width scan | `renderLines` 3255 → 3108 B/frame, `visibleWidth` 1587 → 777 B/frame | Pieces live for one layout call. A padded line is exactly `width` columns by construction, so only the pinned-overflow path needs `truncateToWidth`. Width-0 behavior unchanged (tested). |
| Cache the painter's separator string per palette revision; memoize `prettyModel` | `get sep` 358 → 0 B/frame, `prettyModel` 732 → 0 | Both are pure functions of the palette/model id, invalidated by `themeRevision` and a bounded 64-entry map. |
| Reuse `normalizeStatuses`' result while Pi's status map is unchanged | Removes a per-frame `Map` plus one regex pass per status | Compares entry by entry, so Pi mutating its map in place still rebuilds. (Replaces the earlier "rejected" note below.) |
| Probe Magpie for the served model **once per finished answer**, not once per event, and ask the gateway before the SSH log | A 2 s cooldown still allowed an `ssh` spawn per answer event; an answer now costs at most one probe | `message_end` → `agent_end` for the same message no longer re-probes; a forced probe (model_select) still runs; a failed probe is not marked resolved, so the next event retries. The probe now asks `GET magpie/route?session=…`: 429 bytes, ~80 ms, no subprocess (falls back to the SSH tail, 65–87 ms and ~24 KB, without registry credentials or when the gateway errors). |

160-column footer + rules + spinner, median µs/frame (dark / light):

| Mode | Before → after |
|---|---:|
| Truecolor, no motion | 9.1 → 5.5 / 8.8 → 5.3 |
| Truecolor + shimmer/pulse | 11.7 → 8.4 / 11.8 → 8.4 |
| 256 | 7.3 → 4.4 / 7.1 → 4.3 |
| 16 | 6.3 → 4.0 / 6.3 → 4.0 |
| No color | 4.8 → 2.8 / 4.9 → 2.7 |

Worst case in the 40-case sweep (motion, 40 columns): 16.3 → 12.4 µs. `message_end` (0.058 µs),
the 10k-entry recount (~41 µs, dirty only) and the idle timer count (0) are unchanged.

**Measured and rejected:** quantizing shimmer intensity into a lookup table. Attribution showed the
shimmer is ~10 visible columns, so the whole verb costs under 1 KB/frame; the table changed exact
bytes (a golden frame) for no measurable gain, and was reverted.

## Pi 1.7 integration pass (2026-11-29)

Pi 1.7's `getContextUsage()` rebuilds the session projection and walks the active branch.
Tabline now reuses the result while the session manager, leaf ID and selected model are unchanged.
A pending stats recount also invalidates the context result. Pi integrations without a leaf ID
continue to query on each frame.

A one-off local benchmark used Pi 1.7's real `AgentSession.getContextUsage()` and an in-memory `SessionManager`
with synthetic user entries. It rendered the tabline footer at 120 columns for five batches of 200
frames, appending one entry every 25 frames. Numbers are median batch time per footer frame on Node
26.4.0, excluding Pi's terminal renderer.

| Initial session entries | Before (µs/frame) | After (µs/frame) |
|---|---:|---:|
| 200 | 34.8 | 8.4 |
| 2,000 | 306.9 | 22.1 |
| 10,000 | 1,679 | 80.6 |

Pi context calculations fell from 1,000 to 40 in each run. After editor discovery, each frame
checks only the editor’s mount path. A regression test with 2,000 transcript components counts
zero transcript visits over 1,000 steady-state attachments and verifies that the next replacement
is discovered. A synthetic editor attachment benchmark with 2,000 transcript components measured
68.0 µs before and 0.061 µs after, using median time per attachment over seven batches of 1,000.
Footer disposal clears its status pulse and unsubscribes its background listener.
The spinner is one fixed 12-frame array. A frame indexes it at the existing 120 ms glyph cadence.

## Audit and changes rejected

- `message_end`: ~0.048 → 0.039 µs in the mock (noise-scale; handler unchanged), O(1) stats update.
  **No `tool_execution_start` handler exists** in this extension; its direct cost is zero.
- Full 10k-entry recount: ~41 µs baseline. It runs after dirty lifecycle events, not every frame.
  Retained unchanged: replacing it with only incremental counters risks incorrect totals after
  tree/compaction/session edits.
- Startup import ~771 → 479 ms in these single process samples, mostly Pi imports/cache effects;
  **no startup speedup claimed**. Mock installation ~21.6 → 20.0 ms. Synchronous first appearance
  and `git rev-parse` remain, each with its existing 500ms bound. Async startup would change
  initial palette/project hue, so not included in this no-visual-change pass.
- `tab.ts` does no per-frame file I/O. Registry sweep/write happens when project identity changes;
  git root detection occurs on install/session start, before the same-key check. No TTL cache
  added: cwd can be reinitialized/moved into a repository. Existing registry has best-effort
  cross-process hue selection, not a lock; changing that is unnecessary for this task.
- Rule escape cache: identical inputs return the same array (existing test); bounded to 48 keys,
  cleared on overflow. Plain rules reuse a WeakMap value attached to that array; theme/background/
  width/color mode changes get another key. Nearest-256 cache is bounded (~513 entries).
- Pi `requestRender` already coalesces requests (`pi-tui/dist/tui.js:658`). Additional debounce
  here would add latency without a meaningful measured benefit. No redraw schedule change.
- No repeating timer when idle **without a live status**. A waiting/reconnecting relay dot can
  keep an 80ms pulse interval alive indefinitely; it is not intrinsically short-lived. Running
  spinner has one 55ms/120ms interval; a pulse and 140ms focus fade can coexist temporarily.
  Merging their clocks would change animation sampling/cadence, so rejected. Existing golden
  harness verifies normal idle/shutdown returns to zero intervals.
- Kept editor-tree traversal on each footer render: it is how a newly replaced foreign editor
  is detected. Caching only the previous editor would silently break supi/other editor ownership.
- No full-frame render cache: with status text, cost, elapsed time and token counts all moving per
  frame, the invalidation key would be as expensive as the draw. The normalized-status cache above
  is the only per-frame cache that pays for itself, because its comparison is entry-by-entry and
  allocation-free.
- Focus probe uses no polling/TTL. Cancel invalidates an outstanding result rather than killing
  the subprocess; its existing 500ms timeout bounds it. At most one read plus one queued refresh
  exists, and results after shutdown do not redraw.

## Adjacent finding (fixed in c071982)

The shimmer endpoints used to be computed once at import, so the light theme shimmered with dark-palette colors. `shimmerLabel` now recomputes them whenever `themeRevision` changes; `tests/shimmer.test.ts` covers light visibility and an exact dark → light → dark round trip.

## Keep-awake pass (2026-12-01)

`src/caffeinate.ts` folds the standalone `pi-caffeinate` into Tabline. Measured on one machine (Apple M1 Pro, macOS 27.3, Node 26), real `caffeinate`, 100 acquire/release cycles; a small sample, not a battery claim.

| Cost | Result |
|---|---|
| `acquire()` (the spawn, once per run) | p50 5.4 ms, p95 15.9 ms, max 20.9 ms; p50 stays about 5 ms at 81, 231 and 682 MiB RSS |
| `release()` | p50 22 µs, p95 41 µs |
| `acquire()` while already held (every `turn_start`) | 11.8 ns |
| Module load (after `node:child_process`) | 26 ms in a bare script; `child_process` is already loaded by `magpie.ts` |
| Active handles after release | none (`process.getActiveResourcesInfo()` is empty before and after) |

Checked with `pmset -g assertions`: `sleep` adds only `PreventUserIdleSystemSleep` for the `caffeinate` child (display assertion stays 0); `display` adds `PreventUserIdleDisplaySleep`; release removes both. `kill -9` of the parent ended the child within 1 s. No timer is added.

## Render pass (2026-12-01): the cost is bytes per frame, not CPU

Question: what does an animation frame cost inside Pi itself, in a long session? One machine (Apple M1 Pro, macOS 27.3, Node 26); small samples, not a battery claim. Pi's default `tuiMode` is `fullscreen`, which is what the numbers below use unless noted.

**1. Pi's render cost per frame** (`tests/render-bench.ts`: the real `TuiAltScreen` or `TuiMainScreen`, Pi's own chat viewport layout, a mock terminal, N turns of transcript; 140x45):

| Transcript | fullscreen: animation tick, p50 | fullscreen: streaming + animation, p50 | regular: animation tick, p50 |
|---|---|---|---|
| 60 components | 0.11 ms | 0.29 ms | 0.18 ms |
| 600 | 0.13 ms | 0.30 ms | 1.6 ms |
| 3,000 | 0.19 ms | 0.41 ms | 7.9 ms |
| 9,000 | 0.31 ms | 0.76 ms | 26 ms |

Fullscreen barely grows with the transcript. `regular` mode re-renders the whole scrollback and grows linearly: at 9,000 components one frame is 26 ms, so 18 fps would take about half a core. Pi's own `Working` loader (80 ms, 12.5 fps) has the same problem there; Tabline's 55 ms frames are 1.4x as many. Not changed, because the default mode is not affected.

**2. A/B in a real Pi process** (`pi -ne` against `pi -ne -e tabline`, fresh session, model runs `sleep 40`, middle 30 s, pty 140x45):

| | stock | Tabline, before banding | Tabline, after banding |
|---|---|---|---|
| frames/s | 12.5-13.3 | 17.9 | 17.6-18.0 |
| bytes written/s | 6.1-6.5 KB | **36 KB** | **18.3-18.8 KB** |
| CPU (ps cputime) | 1.5-2.6% | 3.2-4.1% | 2.8-4.2% |
| RSS | 149-153 MiB | 162 MiB | 159-174 MiB |

CPU is not resolved by this method: stock alone moves between 1.5% and 2.6% from run to run. Treat the CPU rows as "about one point above stock".

**3. Where the bytes came from.** The renderer diffs by row: any changed cell rewrites the whole row (`ESC[row;1HESC[2K` plus the row). Only the top rule changes each frame, and in truecolor it carried one color per column for the fade: 1,992 bytes, 93 escape sequences, 89 distinct colors at width 140 (256 colors: 473 bytes). 18 fps x 2 KB = 36 KB/s, which is the measured figure. Over a phone connection through Rex this is about 130 MB/hour against 22 MB/hour for stock.

CPU profiles (`--cpu-prof`, one run each) showed the same: the write to the terminal (`writeUtf8String`) took 32 ms in stock Pi and 1,172 ms with Tabline, while Tabline's own JavaScript took about 234 ms. The process was busy 1.72 s (stock) and 3.55 s (Tabline) over the minute.

**4. Change.** The fade is cut into bands no more than 0.025 apart in OKLab (about one just-noticeable step, on a one-row line): 18 bands on a dark background, 17 on a light one (`fadeBands`, `FADE_BAND_DELTA` in `color.ts`). The endpoints are unchanged, so the last column still lands exactly on the full fade. At width 140 the running top rule drops from 1,992 to 1,026 bytes and from 93 to 38 escape sequences (dark; light is 996 bytes). What is left is mostly the 420 bytes of `─` glyphs and the shimmer's per-character colors. All 94 changed motion snapshots and 86 truecolor snapshots differ only in color escapes; their visible text is identical, and the changed ones are about half the size. After the change: 18.3-18.8 KB/s measured; `writeUtf8String` 542 ms and 2.32 s busy in a single profile run (before: 1,172 ms and 3.55 s; stock: 32 ms and 1.72 s), so roughly two thirds of Tabline's extra busy time went away. `tests/rule-bytes.test.ts` guards the endpoints, the step size and a byte budget (<= 1,100 bytes and <= 45 escapes at width 140).

**Not done.** Shimmer colors are not banded (about 240 bytes per frame; the shimmer's visibility mattered more). No run-length escape such as REP was used, because `visibleWidth` and several terminals do not understand it. The CPU difference to stock is within the run-to-run noise of this method.

## Frame-rate and suggestion pass (2026-12-12)

| Change | Evidence | Behavior/risk |
|---|---|---|
| Animation frame 55 → 80 ms (Pi's own loader cadence) | 18 → 12.5 frames/s: about 31% fewer rewritten rows, so bytes/s and render calls fall by the same share | Spinner glyphs with 70 ms cadences now skip a frame now and then. Motion goldens differ only in glyph phase and elapsed seconds, because the harness ticks by frame count. |
| Pi `regular` mode gets 160 ms frames (`frameMs`, read from `tui.mode`; the timer restarts if the mode switches) | Regular mode repaints the whole scrollback each frame (26 ms at 9,000 components, render pass above) | Fullscreen, the default, is unchanged apart from the row above. |
| Shimmer colors banded like the rule fade (`FADE_BAND_DELTA` apart in OKLab, escape strings cached per palette revision and color mode) | Neighbouring glyphs near the highlight's tails now share an escape (`wor` instead of `w`,`o`,`r` in the golden); the escape strings are no longer built every frame | Peak and base colors unchanged; light shimmer tests still pass. |
| A live status pulse stops after 30 s (`PULSE_LIMIT_MS`) and the dot holds at full color until the status goes quiet | Before, a relay waiting to reconnect kept an 80 ms timer alive indefinitely | The next live stretch pulses again (tested). |
| Prompt-suggestion reply excerpt 8,000 → 3,000 characters | Measured on `devin/swe-2-flash-medium-lightning`: with the provider's automatic prefix cache warm (2,048 tokens cached), 8,000 and 3,000 both answer in 0.41–0.47 s. The very first request (nothing cached) took 7.2 s; the gain from the shorter excerpt is limited to such uncached requests, which send ~2,200 fewer tokens, and was not measured separately | The next step is nearly always in the reply's last lines. |

**Not changed.** Pi does not send `sessionId` to this OpenAI-compatible gateway (session-affinity headers are OpenRouter-only by default), and the provider already caches the fixed system-prompt prefix, so there is nothing to add for caching. Streaming the suggestion was skipped: it is one line, it is checked whole for `NO_SUGGESTION`, and it is only shown once the run settles. The synchronous startup `git rev-parse` and appearance check (~14 ms) stay, because making them async gives a wrong-colored first frame.

## Validation and deployment

- 26 Node tests pass: all five original dark goldens byte-identical, light/256 contrast,
  Pi loader and editor paths, async focus coalescing/cancel/error, retained listener lifecycle,
  original-vs-fast-path equality at widths 0–240 including Chinese/emoji/combining text,
  and plain-rule exact escape comparison.
- TypeScript typecheck passed using the existing compiler; no dependencies installed.
- Live code is synchronized only after verifying it still matches baseline `1e399c4`.
- Existing Pi sessions need `/reload`. No live terminal screenshot or long-running RSS/energy
  profile was captured; timings are reproducible microbenchmarks, not a battery-life claim.
