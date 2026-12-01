# Observatory benchmark: what a reader waits for

One command measures the Observatory as a reader meets it: how soon the map is drawn and settles, how long the main thread
blocks, how smooth frames are, how much memory and how many bytes it takes, and how long search, evidence and the Map
switch take. It runs on a pinned public fixture or on a synthetic galaxy of any size, in a pinned browser and viewport, over
several cold runs, and checks the medians against the budgets in [`budgets.json`](budgets.json) (NFR005, issue #41).

## Run it

From the root of this clone:

```sh
pnpm install --frozen-lockfile && pnpm build
pnpm exec playwright install chromium     # once: Playwright's pinned Chromium build
pnpm bench:observatory --check     # the same, TypeORM is the default
pnpm bench:observatory --fixture synthetic --nodes 50000 --check
```

Each writes `bench/observatory/out/<fixture>.json` and `.md` (`--out <file.json>` moves them) and prints the Markdown.
`--check` exits 1 when a median exceeds its budget or a numeric budget lacks an applicable measurement. A cold or warm metric needs observations from all requested runs. The two-snapshot comparisons run once on TypeORM. On synthetic and external data, they are marked `not applicable`. The JSON lists missing budget keys in `incomplete_budgets`.

Frame, palette, evidence and stability percentiles use nearest rank. For 20 ordered observations p95 is the 19th. Frame, palette and stability reports produced before this correction used the next observation when the rank was an exact integer below the sample size.

| Option | Default | |
|---|---|---|
| `--fixture typeorm` | the default unless `--data-dir` is given | TypeORM at commit `3d55188c0dd1256f520143379ecf97f45e71acba` (MIT), built by [`bench/parity/fixture.sh`](../parity/fixture.sh): `src/` and `LICENSE` only, in a new git repository at `$TMPDIR/parity-typeorm` (`PARITY_FIXTURE` moves it), with a `PROVENANCE` note and the parity benchmark's `tsconfig.json`. Fetched once (network); never committed here. |
| `--fixture synthetic --nodes N --seed S` | 50,000, 1 | The TypeORM sample is indexed, then [`gen-galaxy.mjs`](gen-galaxy.mjs) writes a galaxy of N symbols and about 2.94 N links into the server's galaxy cache, so the real `proofmesh view` serves it. The same seed and size give byte-identical files (`fixture.galaxy_sha256`). Each point maps to one of the sample's real symbol ids in turn, so opening a point shows real evidence. |
| `--runs N` | 3 | Measured cold runs. One more, the machine's first, runs before them and is reported apart. |
| `--budgets <file>` | `budgets.json` | |
| `--inject-task-ms N` | | A main-thread task of N ms right after the first draw: a stand-in for a slowed build, to show `--check` catches one. |
| `--mobile` | | A 390 x 844 touch viewport with the CPU slowed 4x (#565); the same budgets apply. |
| `--query <text>` | `order` | The search timed. |
| `--data-dir <dir>` | | Measure an indexed data directory as it is (`--workspace W --repository R` opens one member). No stability step. |

`PW_EXECUTABLE_PATH` runs another Chromium instead of Playwright's pinned build; the result records which build ran. A
missing pinned build stops the run with the install command above.

## How it measures

- **Pinned:** Playwright's Chromium build (headless shell, `--ignore-gpu-blocklist --enable-gpu`), a 1400×900 viewport at
  1x, the fixture commit or the generator's seed. The result names the hardware, the load average at start and end, the
  browser build and the WebGL renderer, and the ProofMesh commit.
- **Cold runs:** each in a new browser process and profile and a new `proofmesh view`, in a work directory of its own under
  `$TMPDIR` (a copy of the fixture and a fresh data directory), removed when the run ends. Each measure is the median of
  the measured runs, with its range and spread; a time over 100 ms whose runs differ by more than 10% is listed.
- **Warm:** the Galaxy opened again in the same tab after the cold run, with its cached layout and HTTP cache.
- **Load**, timed inside the page from navigation: first contentful paint; the first visible Terrain frame rendered with its first batch of cells;
  final positions once the renderer has drawn the last batch (`data-ready`); long tasks from a `PerformanceObserver`
  from the first script on; time to interactive, the end of the last long task before a quiet second after the first draw;
  total blocking time, each long task's time over 50 ms between first contentful paint and time to interactive; the longest
  task.
- **Memory:** the JS heap (CDP `Performance.getMetrics`) and the resident memory of the browser and every process under it
  (`ps`), once the layout has settled.
- **Bytes:** raw, gzip (level 6, computed here) and transferred (headers and body as sent) for each script, style sheet and
  API response of the cold load. If Chromium withholds a worker body, the benchmark reads the immutable asset outside the
  measured page after the cold load and compresses its decoded bytes. Transferred bytes come from the original response.
  An unavailable measurement is listed in `incomplete_bytes`, its column total is null, and `--check` exits 1.
  **Calls:** the duration of every API request, from resource timing.
- **Frames:** every `requestAnimationFrame` interval for 3 s at rest, then for 5 s while the mouse pans and zooms.
- **Interactions:** search, from typing to the status line naming the matches, five times; the Terrain switch (#46
  replaced the Map), from the Terrain tab's click in Diff to the Terrain drawn and two frames painted, first and again; the
  command palette (#43) over the Terrain, from a query set
  in its field to the frame after its count of matches changes, twenty times, and the longest main-thread task while
  `initialize` (`--palette-query`) is typed a key at a time; symbol to evidence, from a click on the Terrain table's Explore
  button to the Proof lens (#45) showing the symbol's source text, with the API requests between: first for the page's
  first open, then for a second symbol once the lens has drawn (the two best-connected methods or functions whose names no
  other contains). That button runs the same code as a click on the symbol's point; the canvas's own hit test is not in
  the time. Edge to evidence, from a callee (or caller) row of the lens to its call site shown. `evidence.mjs` times the
  same open over more runs against #45's budgets.
- **Stability**, for symbols present in both layouts, as shares of the map's width after fitting each to view: one snapshot
  in two fresh profiles, and snapshot A followed by B, where B is A plus the commit [`snapshot-b.mjs`](snapshot-b.mjs) writes
  (#48): a new file `src/util/Retry.ts` with `withRetry`, `backoffDelay` and `isRetryable`, `QueryBuilder.clearParameters`
  added, `titleCase` removed and the body of `DataSource.initialize` changed. The layouts are the positions in the Galaxy
  payload each page receives. For two loads of the same immutable snapshot, each point retains its index, including
  synthetic points mapped to the same source symbol. Across revisions, the snapshot's point-to-symbol map and each
  declaration's stable key identify the shared points. Playwright reads the settled layout outside the measured page.
  With both loaded, Time's step from A to B is timed in the page, from `]` to B's Terrain drawn
  with its marks (#48).
- **Software renderer:** when the WebGL renderer is SwiftShader, llvmpipe or another software rasteriser, the result says
  so and budgets are read from the software column. Such a run measures the CPU, not a GPU; do not compare it with a GPU run.

### TypeORM layout comparison on 28 November 2026

At `66a9885` the benchmark counted 6,989 of 7,033 points in the same snapshot and 6,988 across the four-file edit. It discarded all 44 points with duplicate display names. With point indices and stable declaration keys, all 7,033 points matched across fresh profiles, with zero displacement. Across revisions 7,032 matched, the maximum displacement was 1.77% of map width, and none moved more than 2%. The measured page made two versioned Galaxy requests across the load and evidence scenarios. The earlier measurement counted a third request made by the benchmark itself.

Three measured cold runs per fixture used an Apple M5 Max, 18 cores, 64 GB, macOS arm64 and Chromium 158.0.8127.18 (Playwright build 1254). The benchmark excludes the first run from the medians. The fixed matcher is in `0fc4567`.

| Fixture | Shared points across fresh profiles | Maximum displacement | Median first draw | Median browser RSS | Configured budgets |
| --- | ---: | ---: | ---: | ---: | --- |
| TypeORM | 7,033 | 0 | 228 ms | 387 MiB | All passed |
| Synthetic, seed 1 | 50,000 | 0 | 249 ms | 449 MiB | All passed |
| Synthetic, seed 1 | 250,000 | 0 | 373 ms | 662 MiB | All passed |

TypeORM and the 250,000-point fixture met the 10% cold-run agreement criterion for every timed interaction with a median over 100 ms. At 50,000 points the repeat Terrain switch took 117, 102 and 101 ms, a 15.7% spread. These measurements predate renderer reuse in #333.

### Returning to Terrain after snapshot Diff

On 2026-11-28, three fresh profiles per fixture measured the return to the map after checking Diff. The previous build recreated the canvas. At `ebf6a8b`, the comparison reuses the canvas and preserves its camera. The timer runs from the click until the Terrain controls are visible and two animation frames have elapsed. The first browser run is reported separately. Both builds used Chromium 158.0.8127.18 (Playwright build 1254) with Metal on an Apple M5 Max with 18 cores and 64 GB of memory.

| Fixture (symbols) | Previous median repeat switch (ms) | Repeat switch, three runs (ms) | Median cold first draw (ms) | Median browser RSS at load (MiB) |
| --- | ---: | --- | ---: | ---: |
| TypeORM (7,033) | 100 | 50, 50, 50 | 232 | 388 |
| Synthetic (50,000) | 102 | 50, 49, 50 | 251 | 450 |
| Synthetic (250,000) | 265 | 51, 50, 50 | 403 | 662 |

All three fixtures passed their configured budgets. TypeORM and the 50,000-symbol fixture met the 10% agreement criterion for cold timings with medians over 100 ms. At 250,000 symbols, first draw and time to interactive each had a 12.2% spread, and layout settling had an 11.6% spread. The repeat switch stayed within 1 ms across the three runs. [Full reports for all three fixtures](https://github.com/QuintinBotes/proofmesh/issues/41#issuecomment-7245363576)

### First visible Terrain draw

On 2026-11-28, Chromium 158.0.8127.18 (Playwright build 1254, ANGLE Metal) ran on an 18-core Apple M5 Max with 64 GB of memory. Each fixture used three fresh browser profiles and a separate first run. The earlier timing at `ebf6a8b` records when the summary footer displays the symbol count. At `b5c483e`, the first-draw timing records the first visible map frame containing a batch of cells. A small map can draw every cell in that first batch.

| Fixture | Earlier footer (ms) | First visible draw, three cold runs (ms) | Final layout, median (ms) | First visible draw, warm median (ms) |
| --- | ---: | --- | ---: | ---: |
| TypeORM (7,033 symbols) | 232 | 328, 328, 330 | 330 | 123 |
| Synthetic (50,000) | 251 | 377, 369, 473 | 380 | 167 |
| Synthetic (250,000) | 403 | 543, 541, 558 | 663 | 275 |

All three fixtures passed the configured budgets. At 50,000 symbols, first draw and layout settling each had a 27.6% spread and time to interactive had a 27.8% spread. The other two fixtures met the 10% agreement criterion for cold timings above 100 ms. [Full reports for all three fixtures](https://github.com/QuintinBotes/proofmesh/issues/41#issuecomment-7245486001)

### Worker bytes in the initial JavaScript total

On 2026-11-28, commit `4da4d6b` measured three cold profiles per fixture on an Apple M5 Max (18 cores, 64 GB) with Chromium 158.0.8127.18, Playwright build 1254 and ANGLE Metal. Each fixture passed its configured budgets. Independent level-6 compression of the four built scripts reproduced the reported script total. The worker was 1,293 bytes decoded, and the original browser response used Brotli. The measured page still made two versioned Galaxy requests across the load and evidence scenarios.

| Fixture | Previous script gzip total (bytes) | Complete script gzip total (bytes) | Worker gzip (bytes) | Worker transferred (bytes) |
| --- | ---: | ---: | ---: | ---: |
| TypeORM (7,033 symbols) | 226153 | 226737 | 584 | 553 |
| Synthetic (50,000) | 226737 | 226737 | 584 | 553 |
| Synthetic (250,000) | 226153 | 226737 | 584 | 553 |

Earlier totals varied by 584 bytes depending on whether Chromium exposed the worker body. The complete totals agree across fixtures. TypeORM and the 50,000-symbol fixture exceeded the 10% cold-run agreement criterion for first draw, layout settling and time to interactive. Their largest spreads were 20.6% and 10.3%, respectively. The 250,000-symbol fixture met the agreement criterion. [Full reports for all three fixtures](https://github.com/QuintinBotes/proofmesh/issues/41#issuecomment-7245634737)

### Nearest-rank percentiles and complete budgets

On 2026-11-28, commit `fb0f0a3f` ran on an 18-core Apple M5 Max with 64 GB of memory, Chromium 158.0.8127.18 (Playwright build 1254) and ANGLE Metal. Each fixture used three cold profiles after a separate initial run.

| Fixture | Pan/zoom p95 | Palette p95 | First draw, median | Largest cold timing spread above 100 ms | Over or incomplete budgets |
| --- | ---: | ---: | ---: | ---: | --- |
| TypeORM | 16.7 ms | 18.2 ms | 292 ms | 7.9% | None |
| Synthetic 50,000 | 16.7 ms | 18.1 ms | 351 ms | 10.3% | None |
| Synthetic 250,000 | 16.7 ms | 17.8 ms | 590 ms | 4.2% | None |

Cold timings exceeded the 10% agreement target on Synthetic 50,000. Synthetic runs marked the three two-snapshot budgets inapplicable. [Full reports for all three fixtures](https://github.com/QuintinBotes/proofmesh/issues/41#issuecomment-7247720664)

### Three cold profiles on all fixtures

On 2026-11-29, commit `24bc04a5` met the 10% cold-run agreement criterion on TypeORM and both synthetic fixtures. Each fixture used three fresh Chromium profiles after a separate initial run. The machine was an 18-core Apple M5 Max with 64 GB RAM, running Chromium 158.0.8127.18, Playwright build 1254, and ANGLE Metal.

| Fixture | First draw, three cold runs (ms) | Largest spread among cold timings with median over 100 ms | Median browser RSS (MiB) |
| --- | --- | ---: | ---: |
| TypeORM (8,218 symbols) | 326, 361, 350 | 10.0% | 389 |
| Synthetic (50,000 symbols) | 416, 417, 398 | 4.6% | 448 |
| Synthetic (250,000 symbols) | 552, 565, 563 | 2.3% | 657 |

All three fixtures reported every applicable budget within its limit. The TypeORM run with a deliberate 200 ms main-thread task measured 200 ms against the 100 ms budget and exited 1. The undelayed runs exited 0. [Full reports, including load averages and individual budgets](https://github.com/QuintinBotes/proofmesh/issues/41#issuecomment-7254354965)

## Budgets

A budget is the bar today's build must meet; `--check` compares it with the median. A target is the bar an Observatory
spec sets; when that spec lands, its row's budget is tightened to the target. A row without a budget is measured and
reported only. The software column starts equal to the GPU column. One set of budgets applies to every fixture and size;
a spec's target may name a size.

The budgets carried over from the first version of this benchmark are unchanged (first draw 10 s, frames 17 and 33 ms at
p95, search 200 ms, Map switch 2 s), except that #46 tightened the first draw on a GPU to its 1 s target and the Map switch is now the Terrain switch. The one new budget, the longest main-thread task at 100 ms, is the RAIL response bar:
a task that long delays the answer to a click visibly. It is what makes `--check` fail on a build slowed by a 200 ms task
(`--inject-task-ms 200`); long-task durations are reported rounded, so a budget of 200 ms would let that task through.

| Measure | Key | GPU | Software | Target |
|---|---|---|---|---|
| First drawn map, cold | `cold.first_draw_ms` | 1,000 ms (tightened by #46) | 10,000 ms | ≤ 1.0 s at 50,000 symbols (#46 SC-001) |
| Final positions (layout settled), cold | `cold.settled_ms` | - | - | ≤ 0.6 s TypeORM, ≤ 1.0 s at 50,000, ≤ 2.5 s at 250,000 (#44 SC-001) |
| Total blocking time, cold | `cold.tbt_ms` | - | - | ≤ 200 ms at 50,000 symbols (#47 SC-002) |
| Longest main-thread task, cold | `cold.longest_task_ms` | 100 ms | 100 ms | ≤ 50 ms after first paint at 50,000 symbols (#47 SC-002) |
| Frame at rest, p95 | `cold.frame_idle_p95_ms` | 17 ms | 17 ms | - |
| Pan and zoom frame, p95 | `cold.frame_pan_zoom_p95_ms` | 33 ms | 33 ms | ≤ 16.7 ms at 50,000, ≤ 33 ms at 250,000 (#46 SC-001) |
| Search | `cold.search_ms` | 200 ms | 200 ms | - |
| Symbol to evidence | `cold.symbol_to_evidence_ms` | - | - | ≤ 150 ms p95 warm (#45 SC-001) |
| Symbol to evidence, first open | `cold.symbol_to_evidence_first_ms` | - | - | ≤ 400 ms (#45 SC-001) |
| Symbol to evidence, requests | `cold.symbol_to_evidence_requests` | - | - | 1 (#45 SC-002) |
| Edge to evidence | `cold.edge_to_evidence_ms` | - | - | ≤ 150 ms p95 warm (#45 SC-001) |
| Command palette, query to matches, p95 | `cold.palette_p95_ms` | 50 ms | 50 ms | - |
| Command palette, longest task while typing | `cold.palette_typing_longest_task_ms` | 50 ms | 50 ms | - |
| Terrain switch | `cold.terrain_switch_ms` | 2,000 ms | 2,000 ms | - |
| Initial JavaScript, gzip | `cold.script_gzip_kb` | - | - | ≤ 150 KB (#47 SC-001) |
| Transferred on a cold load, before data | `cold.transferred_kb` | 250 | 250 | ≤ 250 KB before data (#47 SC-001) |
| Browser memory, all processes | `cold.browser_rss_mb` | - | - | reported only; SC-005 is app memory below |
| App memory, total minus the baseline measured in the same run | `cold.app_rss_mb` | 150 MB up to 20,000 symbols, 300 MB up to 250,000 | same | ≤ 150 MB at TypeORM scale, ≤ 300 MB at 250,000 (#47 SC-005) |
| First drawn map, warm | `warm.first_draw_ms` | - | - | ≤ 300 ms at 50,000 symbols (#47 SC-003) |
| Time, a step between two loaded snapshots | `warm.time_step_ms` | 300 ms (#48) | 300 ms | ≤ 300 ms (#48 SC-002) |
| Shared symbols moved more than 2% of the map's width, A then B (share) | `stability.a_to_b.moved_2pct` | 0.01 (#48) | 0.01 | ≤ 1% (#48 SC-001) |
| Farthest a shared symbol moved, A then B (share of the map's width) | `stability.a_to_b.max` | 0.02 (#275) | 0.02 | ≤ 2% (#48 scenario 1, #275) |

## Latest results

### Terrain transfer and cold-run repeatability (2026-11-28)

Apple M5 Max, 18 cores, 64 GB, Darwin 27.2.0 arm64. Chromium 158.0.8127.18 used Playwright build 1254 and ANGLE on Metal. The benchmark ran the Terrain implementation from `5a0fbd0` in three fresh browser profiles per fixture, with a separate first run. First draw, RSS and script size below refer to the cold load. The gzip column measures the Terrain response body.

| Fixture | First draw (median) | Terrain (gzip bytes) | Initial scripts (gzip KiB) | Browser RSS (MiB) | 1-minute load, start → end | Budget misses |
|---|---:|---:|---:|---:|---:|---:|
| TypeORM (7,033 symbols) | 230 ms | 125,133 | 221 | 388 | 17.4296875 → 7.32275390625 | 0 |
| 50,000 symbols | 250 ms | 736,433 | 221 | 452 | 6.896484375 → 3.62353515625 | 0 |
| 250,000 symbols | 372 ms | 3,756,989 | 221 | 662 | 3.5732421875 → 2.54345703125 | 0 |

The baseline v6 responses were 1,484,004 bytes gzip at 50,000 symbols and 7,991,286 bytes at 250,000. Terrain requests the area bundles and degrees it renders. The full response still supplies the individual symbol links. The Terrain response meets the 1 MB and 5 MB payload targets. Initial scripts, browser RSS and progressive area loading remain open in #47.

Cold timings above 100 ms with a spread greater than 10% (#41):

- TypeORM (7,033 symbols) — `first_draw_ms`, `settled_ms`, `tti_ms`, `terrain_switch_cold_ms`.
- 50,000 symbols — `terrain_switch_ms`.
- 250,000 symbols — all timings within 10%.

The 200 ms injected-task control recorded a 200 ms longest task and exceeded the 100 ms budget. The three normal runs for each fixture used the production build without the injected task.

### Earlier measurements

Measured on 2026-11-27 on an Apple M5 Max (18 cores, 64 GB, macOS Darwin 25.6.0) shared with other jobs: its one-minute
load average was between about 10 and 30 at the start and end of the runs, and each table names the load at its own start
and end. The browser drew through the GPU (ANGLE on Metal) in every run, so no run used the software column. Under that
load the cold runs did not agree within 10% on every time over 100 ms (each table lists the measures that did not); the
frame times, the palette, the settled layout and the memory did agree. Rerun on a quiet machine before comparing a number
here with another run.

The TypeORM tables were measured on this branch merged with main, after the Proof lens (#45) and the command palette (#43)
landed; the commit each names is the branch head the merge was made on, with the merge as its uncommitted changes. The
synthetic tables were measured before that merge, at the commit each names: there, symbol to evidence took 4 requests,
and there are no palette rows. Their "Transferred on a cold load, before data" row was recomputed from each run's own byte
list after the runs, when the measure was narrowed to scripts and style sheets as #47 counts it; the assets are the same
bytes in every run of one build.

What the tables say against the targets of the Observatory specs:

- **Over budget then, within it now:** the longest main-thread task at 50,000 symbols (116 ms) and at 250,000 (280 ms),
  against 100 ms (#208); on the Terrain after #47 and #208 it is 73 ms and 70 ms (the second section below). On the
  TypeORM sample it is 81 ms, within budget; `--check` exits 0 there and 1 on the slowed build.
- **Within budget, new since the merge:** symbol to evidence in 1 request, 62 ms warm and 53 ms on a page's first open
  (#45 asks ≤ 150 ms and ≤ 400 ms); edge to evidence in 0 requests; the palette's query to matches 17.9 ms at p95 and no
  long task while typing (budgets 50 ms).
- **Far from their targets, not yet budgeted:** final positions arrive after 84 s on the TypeORM sample and at 50,000
  symbols (#44 asks 0.6 s and 1.0 s); 409 KB of initial JavaScript gzip, sent uncompressed, 1.54 MB of scripts and style
  sheets transferred on a cold load, before data (#47 asks 150 KB and 250 KB); browser memory 558 MB at 50,000 and 819 MB
  at 250,000 (#47 asks 300 and 600 MB); the A-to-B commit moves 62% of the TypeORM sample's shared symbols more than 2% of
  the map's width, and one snapshot in two fresh profiles is not identical (#44).

### After Time (#48)

Measured on 2026-11-27 on the same machine and browser (ANGLE on Metal, Apple M5 Max), 3 cold runs on the TypeORM sample,
the Time branch uncommitted on d372748. Other jobs shared the machine: the one-minute load average was 68 at the start and
130 at the end, so the cold load times spread widely. Snapshot B is now the commit in `snapshot-b.mjs`.

| Fixture | First drawn map, cold | Pan and zoom p95 | Time step, loaded | Moved > 2%, A then B (max) | Longest task, cold |
|---|---|---|---|---|---|
| TypeORM sample (7,033 symbols) | 758 ms | 16.8 ms | 75 ms | 0.59% (16.24%) | 83 ms |

`--check` exits 0, so every budget is met, the two new ones included: the Time step at most 300 ms (#48 SC-002), and at most
1% of shared symbols moving more than 2% of the width (#48 SC-001). The new file `src/util/Retry.ts` re-packs the strips of
`src/util`, so a few of that directory's symbols move further, up to 16%. #48 scenario 1 asks that none moves more than 2%,
and meeting that is the layout's to fix (#44).

### After the Terrain (#46)

Measured on 2026-11-27 on the same machine and browser (ANGLE on Metal, Apple M5 Max, one-minute load average about 5),
3 cold runs each, the Terrain branch uncommitted on d483c83. The Map switch is now the Terrain switch, from Diff back to
the Terrain, drawn again from the payload it holds.

| Fixture | First drawn map, cold | Final positions, cold | Pan and zoom p95 | Search | Terrain switch | Longest task, cold | Memory, all processes |
|---|---|---|---|---|---|---|---|
| TypeORM sample (7,033 symbols) | 148 ms | 212 ms | 16.7 ms | 28 ms | 50 ms | 59 ms | 382 MB |
| Synthetic, 50,000 symbols | 172 ms | 262 ms | 16.7 ms | 22 ms | 83 ms | 84 ms | 440 MB |
| Synthetic, 250,000 symbols | 211 ms | 389 ms | 16.8 ms | 53 ms | 204 ms | 168 ms, over the 100 ms budget (#208) | 629 MB |

`--check` exits 0 on the TypeORM sample and at 50,000 symbols, where #46 SC-001 is met (first draw at most 1.0 s, pan
and zoom p95 at most 16.7 ms). At 250,000 the pan and zoom p95 is 16.8 ms against #46's and #42's 33 ms, and `--check`
exits 1 on the longest task alone, as it did before. Initial JavaScript is 208 KB gzip (409 KB with cosmos.gl). On the
TypeORM sample the A-to-B commit moves no shared symbol more than 2% of the map's width (max 1.93%).

### After compression, caching, the parsing worker and the Terrain's first load in tasks (#47, #208)

Measured on 2026-11-28 on the same machine and browser (ANGLE on Metal), 3 cold runs each, branch
`goal/47-observatory-budgets` at 5abe07b (the Terrain, #46, and Time, #48, merged in), under a one-minute load average of
76 to 137 (each run's table names its own). The Galaxy payload now loads from `GET /api/v1/galaxy/v5/<snapshot>`, which
the tables list as `/api/v1/galaxy/v5/:snapshot`.

| Fixture | First drawn map, cold | Final positions, cold | First drawn map, warm | Longest task, cold | Total blocking time | Memory, all processes | `--check` |
|---|---|---|---|---|---|---|---|
| TypeORM sample (7,033 symbols) | 705 ms | 788 ms | 181 ms | 70 ms | 26 ms | 392 MB | exits 0 |
| Synthetic, 50,000 symbols | 944 ms | 1,069 ms | 194 ms | 73 ms | 29 ms | 453 MB | exits 0 |
| Synthetic, 250,000 symbols | 834 ms | 1,187 ms | 214 ms | 70 ms, within the 100 ms budget (was 168 ms) | 45 ms | 648 MB | exits 0 |

On 2026-11-27, at 4bf0a03 before Time was merged and at a load average of 11 to 57, the same benchmark gave a longest
task of 54 ms at 250,000, 57 ms at 50,000 and 53 ms on TypeORM, with first draws of 957, 272 and 210 ms.

At 250,000 symbols the longest task was the Terrain building its renderer: sigma processes every one of the 32,000
cells in one go, and compiles its shaders, in the task that constructs it. The renderer is now built on the area anchors
and bundles alone, after its shaders were compiled on a throwaway canvas while the payload loaded; the points layer
follows in a task of its own, then the cells in two batches. The first draws above were taken at a load average up to 57
and do not compare with the Terrain's table above (load about 5). Back to back at one load (about 45) on the same
250,000 symbols, main and this branch draw within about 20 ms of each other once the payload has arrived, and main's
230 ms task is gone.

Initial JavaScript for the Terrain is 210 KB gzip: the app (97 KB), sigma (107 KB, which the Terrain needs) and the
Terrain view (10 KB). It is sent as Brotli, 183 KB transferred before data (main sends 213 KB gzip of it uncompressed),
within #47's 250 KB; its 150 KB target is out of reach while sigma alone is 107 KB. With Time merged the bench reads
213 KB gzip and 186 KB transferred. Browser memory is still over #47's
300 MB and 600 MB.

### After the path-tree layout (#44)

Measured on 2026-11-27 with the layout of #44 merged with this benchmark: the same machine and browser as below (ANGLE on
Metal, Apple M5 Max, one-minute load average 14 to 17), ProofMesh commit 24023db with the merge uncommitted. Positions now
arrive with the snapshot, so final positions follow the first draw within a frame or two. The tables below were measured
before #44 and keep its 84 s for comparison.

| Fixture | Final positions, cold (median) | First drawn map, cold | Longest task, cold | Stability, same snapshot | Stability, A then B: moved > 2% (max) |
|---|---|---|---|---|---|
| TypeORM sample (7,033 symbols), 3 runs | 277 ms (275–290 ms) | 212 ms | 0 ms | 0.00% | 0.00% (1.93%) |
| Synthetic, 50,000 symbols, 3 runs | 318 ms (312–324 ms) | 225 ms | 57 ms | 0.00% | no commit to change |
| Synthetic, 250,000 symbols, 1 run | 464 ms | 262 ms | 115 ms, over the 100 ms budget (#208) | 0.00% | no commit to change |

`--check` exits 0 on the TypeORM sample and at 50,000 symbols. At 250,000 it exits 1 on the longest task alone, which was
280 ms before #44.

### TypeORM sample

`pnpm bench:observatory --fixture typeorm --check`

Measured on 2026-11-27T16:55:11.292Z. Fixture: typeorm @ 3d55188c0dd1256f520143379ecf97f45e71acba (MIT), 7,033 symbols. ProofMesh commit 91b05f7a4e37eabb4f3acfc8a9122f014d6c5392 with uncommitted changes.
Machine: Apple M5 Max, 18 cores, 64 GB, Darwin 25.6.0 arm64; load average 9.75 12.17 16.26 at start, 13.34 14.06 16.26 at end; 6 GB free.
Browser: Chromium 158.0.8127.18 (Playwright 1.65.0 pinned build 1254 (headless shell)), headless, viewport 1400×900 @1x. WebGL renderer: ANGLE (Apple, ANGLE Metal Renderer: Apple M5 Max, Unspecified Version).
Medians of 3 cold runs, each in a fresh browser profile and a fresh `proofmesh view`; warm is the Galaxy opened again in the same tab, its layout and HTTP cache kept. The first run on the machine is reported apart.

| Measure | Median | Spread | First run | Budget | Target | Status |
|---|---|---|---|---|---|---|
| First contentful paint, cold | 116 ms | 108 ms–156 ms (41.4%) | 116 ms | - | - | - |
| First drawn map, cold | 203 ms | 181 ms–341 ms (78.8%) | 207 ms | 10,000 ms (gpu) | ≤ 1.0 s at 50,000 symbols (#46 SC-001) | within |
| Final positions (layout settled), cold | 83,642 ms | 83,609 ms–83,821 ms (0.3%) | 83,747 ms | - | ≤ 0.6 s TypeORM, ≤ 1.0 s at 50,000, ≤ 2.5 s at 250,000 (#44 SC-001) | - |
| Time to interactive, cold | 309.6 ms | 282.8 ms–494.9 ms (68.5%) | 393.2 ms | - | - | - |
| Total blocking time, cold | 31 ms | 28 ms–53 ms (80.6%) | 110 ms | - | ≤ 200 ms at 50,000 symbols (#47 SC-002) | - |
| Longest main-thread task, cold | 81 ms | 78 ms–103 ms (30.9%) | 160 ms | 100 ms (gpu) | ≤ 50 ms after first paint at 50,000 symbols (#47 SC-002) | within |
| JS heap | 17 MB | 15 MB–19 MB (23.5%) | 10 MB | - | - | - |
| Browser memory, all processes | 476 MB | 475 MB–477 MB (0.4%) | 476 MB | - | ≤ 300 MB at 50,000, ≤ 600 MB at 250,000 (#47 SC-005) | - |
| Frame at rest, p50 | 16.7 ms | - | 16.7 ms | - | - | - |
| Frame at rest, p95 | 16.7 ms | - | 16.7 ms | 17 ms (gpu) | - | within |
| Frame at rest, max | 16.8 ms | 16.8 ms–33.4 ms (98.8%) | 16.8 ms | - | - | - |
| Pan and zoom frame, p50 | 16.7 ms | - | 16.7 ms | - | - | - |
| Pan and zoom frame, p95 | 16.8 ms | 16.7 ms–16.8 ms (0.6%) | 16.7 ms | 33 ms (gpu) | ≤ 16.7 ms at 50,000, ≤ 33 ms at 250,000 (#46 SC-001) | within |
| Pan and zoom frame, max | 16.8 ms | - | 16.8 ms | - | - | - |
| Search | 28 ms | 26 ms–28 ms (7.1%) | 30 ms | 200 ms (gpu) | - | within |
| Symbol to evidence, first open | 53 ms | 51 ms–68 ms (32.1%) | 77 ms | - | ≤ 400 ms (#45 SC-001) | - |
| Symbol to evidence | 62 ms | 61 ms–62 ms (1.6%) | 66 ms | - | ≤ 150 ms p95 warm (#45 SC-001) | - |
| Symbol to evidence, requests | 1 | - | 1 | - | 1 (#45 SC-002) | - |
| Edge to evidence | 49 ms | - | 48 ms | - | ≤ 150 ms p95 warm (#45 SC-001) | - |
| Edge to evidence, requests | 0 | - | 0 | - | - | - |
| Map switch | 84 ms | 82 ms–91 ms (10.7%) | 125 ms | 2,000 ms (gpu) | - | within |
| Map switch, first | 98 ms | 94 ms–103 ms (9.2%) | 138 ms | - | - | - |
| Command palette, query to matches, p50 | 16.9 ms | - | 16.9 ms | - | - | - |
| Command palette, query to matches, p95 | 17.9 ms | 17.3 ms–18 ms (3.9%) | 17.7 ms | 50 ms (gpu) | - | within |
| Command palette, query to matches, max | 17.9 ms | 17.3 ms–18 ms (3.9%) | 17.7 ms | - | - | - |
| Command palette, longest task while typing | 0 ms | - | 0 ms | 50 ms (gpu) | - | within |
| Initial JavaScript, gzip | 409 KB | - | 409 KB | - | ≤ 150 KB (#47 SC-001) | - |
| Transferred on a cold load, before data | 1,540 KB | - | 1,540 KB | - | ≤ 250 KB before data (#47 SC-001) | - |
| First contentful paint, warm | 60 ms | - | - | - | - | - |
| First drawn map, warm | 70 ms | 67 ms–75 ms (11.4%) | - | - | ≤ 300 ms at 50,000 symbols (#47 SC-003) | - |
| Final positions (layout settled), warm | 163 ms | 160 ms–164 ms (2.5%) | - | - | - | - |
| Time to interactive, warm | 157.3 ms | 155.6 ms–158.5 ms (1.8%) | - | - | - | - |
| Total blocking time, warm | 18 ms | 14 ms–18 ms (22.2%) | - | - | - | - |
| Longest main-thread task, warm | 68 ms | 64 ms–68 ms (5.9%) | - | - | - | - |
| JS heap, warm | 21 MB | 20 MB–40 MB (95.2%) | - | - | - | - |
| Browser memory, all processes, warm | 586 MB | 565 MB–586 MB (3.6%) | - | - | - | - |

Cold runs differ by more than 10% on: fcp_ms, first_draw_ms, tti_ms.

| Bytes, cold load | Raw | Gzip | Transferred |
|---|---|---|---|
| stylesheet (1) | 17 KB | 4 KB | 17 KB |
| script (2) | 1,522 KB | 409 KB | 1,523 KB |
| api (4) | 747 KB | 165 KB | 203 KB |

| API call | Calls | Median | Max |
|---|---|---|---|
| `/api/v1/galaxy` | 1 | 18.8 ms | 54.4 ms |
| `/api/v1/galaxy/symbol` | 11 | 11.8 ms | 94.9 ms |
| `/api/v1/snapshots` | 1 | 4.5 ms | 11.7 ms |
| `/api/v1/tools/get_overview` | 1 | 19.4 ms | 46.2 ms |
| `/api/v1/tools/workspace_status` | 1 | 77.5 ms | 120.1 ms |

| Stability (share of map width) | Shared symbols | Median | p90 | Max | Moved > 2% | Moved > 5% |
|---|---|---|---|---|---|---|
| Same snapshot, two fresh profiles | 6,989 | 0.14% | 0.86% | 5.26% | 1.37% | 0.01% |
| Snapshot A, then B (a commit touching four files) | 6,989 | 2.73% | 3.83% | 12.53% | 62.21% | 0.53% |

Every budget is met.

### TypeORM sample, slowed by a 200 ms main-thread task

`pnpm bench:observatory --fixture typeorm --runs 1 --inject-task-ms 200 --check`

Measured on 2026-11-27T17:00:06.442Z. Fixture: typeorm @ 3d55188c0dd1256f520143379ecf97f45e71acba (MIT), 7,033 symbols. ProofMesh commit 91b05f7a4e37eabb4f3acfc8a9122f014d6c5392 with uncommitted changes.
Machine: Apple M5 Max, 18 cores, 64 GB, Darwin 25.6.0 arm64; load average 20.65 15.62 16.77 at start, 39.95 30.74 23.14 at end; 5.5 GB free.
Browser: Chromium 158.0.8127.18 (Playwright 1.65.0 pinned build 1254 (headless shell)), headless, viewport 1400×900 @1x. WebGL renderer: ANGLE (Apple, ANGLE Metal Renderer: Apple M5 Max, Unspecified Version).
Medians of 1 cold run, each in a fresh browser profile and a fresh `proofmesh view`; warm is the Galaxy opened again in the same tab, its layout and HTTP cache kept. The first run on the machine is reported apart. A 200 ms main-thread task was injected after the first draw (--inject-task-ms).

| Measure | Median | Spread | First run | Budget | Target | Status |
|---|---|---|---|---|---|---|
| First contentful paint, cold | 160 ms | - | 124 ms | - | - | - |
| First drawn map, cold | 508 ms | - | 233 ms | 10,000 ms (gpu) | ≤ 1.0 s at 50,000 symbols (#46 SC-001) | within |
| Final positions (layout settled), cold | 84,172 ms | - | 83,878 ms | - | ≤ 0.6 s TypeORM, ≤ 1.0 s at 50,000, ≤ 2.5 s at 250,000 (#44 SC-001) | - |
| Time to interactive, cold | 843.5 ms | - | 554.6 ms | - | - | - |
| Total blocking time, cold | 187 ms | - | 194 ms | - | ≤ 200 ms at 50,000 symbols (#47 SC-002) | - |
| Longest main-thread task, cold | 200 ms | - | 200 ms | 100 ms (gpu) | ≤ 50 ms after first paint at 50,000 symbols (#47 SC-002) | over budget |
| JS heap | 20 MB | - | 18 MB | - | - | - |
| Browser memory, all processes | 481 MB | - | 479 MB | - | ≤ 300 MB at 50,000, ≤ 600 MB at 250,000 (#47 SC-005) | - |
| Frame at rest, p50 | 16.7 ms | - | 16.7 ms | - | - | - |
| Frame at rest, p95 | 16.8 ms | - | 16.8 ms | 17 ms (gpu) | - | within |
| Frame at rest, max | 33.3 ms | - | 33.3 ms | - | - | - |
| Pan and zoom frame, p50 | 16.7 ms | - | 16.7 ms | - | - | - |
| Pan and zoom frame, p95 | 16.7 ms | - | 16.7 ms | 33 ms (gpu) | ≤ 16.7 ms at 50,000, ≤ 33 ms at 250,000 (#46 SC-001) | within |
| Pan and zoom frame, max | 16.8 ms | - | 16.8 ms | - | - | - |
| Search | 28 ms | - | 13 ms | 200 ms (gpu) | - | within |
| Symbol to evidence, first open | 79 ms | - | 94 ms | - | ≤ 400 ms (#45 SC-001) | - |
| Symbol to evidence | 139 ms | - | 83 ms | - | ≤ 150 ms p95 warm (#45 SC-001) | - |
| Symbol to evidence, requests | 1 | - | 1 | - | 1 (#45 SC-002) | - |
| Edge to evidence | 49 ms | - | 44 ms | - | ≤ 150 ms p95 warm (#45 SC-001) | - |
| Edge to evidence, requests | 0 | - | 0 | - | - | - |
| Map switch | 108 ms | - | 95 ms | 2,000 ms (gpu) | - | within |
| Map switch, first | 109 ms | - | 116 ms | - | - | - |
| Command palette, query to matches, p50 | 16.8 ms | - | 17 ms | - | - | - |
| Command palette, query to matches, p95 | 17.2 ms | - | 17.9 ms | 50 ms (gpu) | - | within |
| Command palette, query to matches, max | 17.2 ms | - | 17.9 ms | - | - | - |
| Command palette, longest task while typing | 0 ms | - | 0 ms | 50 ms (gpu) | - | within |
| Initial JavaScript, gzip | 409 KB | - | 409 KB | - | ≤ 150 KB (#47 SC-001) | - |
| Transferred on a cold load, before data | 1,540 KB | - | 1,540 KB | - | ≤ 250 KB before data (#47 SC-001) | - |
| First contentful paint, warm | 72 ms | - | - | - | - | - |
| First drawn map, warm | 112 ms | - | - | - | ≤ 300 ms at 50,000 symbols (#47 SC-003) | - |
| Final positions (layout settled), warm | 418 ms | - | - | - | - | - |
| Time to interactive, warm | 414.5 ms | - | - | - | - | - |
| Total blocking time, warm | 174 ms | - | - | - | - | - |
| Longest main-thread task, warm | 200 ms | - | - | - | - | - |
| JS heap, warm | 20 MB | - | - | - | - | - |
| Browser memory, all processes, warm | 609 MB | - | - | - | - | - |

| Bytes, cold load | Raw | Gzip | Transferred |
|---|---|---|---|
| stylesheet (1) | 17 KB | 4 KB | 17 KB |
| script (2) | 1,522 KB | 409 KB | 1,523 KB |
| api (4) | 747 KB | 165 KB | 203 KB |

| API call | Calls | Median | Max |
|---|---|---|---|
| `/api/v1/galaxy` | 1 | 79.1 ms | 79.1 ms |
| `/api/v1/galaxy/symbol` | 12 | 26.4 ms | 93.2 ms |
| `/api/v1/snapshots` | 1 | 41.1 ms | 41.1 ms |
| `/api/v1/tools/get_overview` | 1 | 83.8 ms | 83.8 ms |
| `/api/v1/tools/workspace_status` | 1 | 264.3 ms | 264.3 ms |

| Stability (share of map width) | Shared symbols | Median | p90 | Max | Moved > 2% | Moved > 5% |
|---|---|---|---|---|---|---|
| Same snapshot, two fresh profiles | 6,989 | 0.32% | 0.77% | 5.50% | 1.04% | 0.07% |
| Snapshot A, then B (a commit touching four files) | 6,989 | 2.64% | 3.46% | 11.99% | 67.42% | 1.04% |

Over budget: Longest main-thread task, cold.

### Synthetic galaxy, 50,000 symbols (before the merge)

`pnpm bench:observatory --fixture synthetic --nodes 50000 --check`

Measured on 2026-11-27T16:07:28.029Z. Fixture: synthetic galaxy (sha256 7a8f5b0c013b), its points mapped to the TypeORM sample @ 3d55188c0dd1256f520143379ecf97f45e71acba (MIT), 50,000 symbols. ProofMesh commit d1c082e5d089c05c2655506335cef84bd25eef3f with uncommitted changes.
Machine: Apple M5 Max, 18 cores, 64 GB, Darwin 25.6.0 arm64; load average 12.98 13.53 17.56 at start, 9.89 10.56 14.89 at end; 7.3 GB free.
Browser: Chromium 158.0.8127.18 (Playwright 1.65.0 pinned build 1254 (headless shell)), headless, viewport 1400×900 @1x. WebGL renderer: ANGLE (Apple, ANGLE Metal Renderer: Apple M5 Max, Unspecified Version).
Medians of 3 cold runs, each in a fresh browser profile and a fresh `proofmesh view`; warm is the Galaxy opened again in the same tab, its layout and HTTP cache kept. The first run on the machine is reported apart.

| Measure | Median | Spread | First run | Budget | Target | Status |
|---|---|---|---|---|---|---|
| First contentful paint, cold | 116 ms | 112 ms–116 ms (3.4%) | 112 ms | - | - | - |
| First drawn map, cold | 180 ms | 158 ms–200 ms (23.3%) | 198 ms | 10,000 ms (gpu) | ≤ 1.0 s at 50,000 symbols (#46 SC-001) | within |
| Final positions (layout settled), cold | 83,682 ms | 83,632 ms–83,682 ms (0.1%) | 83,699 ms | - | ≤ 0.6 s TypeORM, ≤ 1.0 s at 50,000, ≤ 2.5 s at 250,000 (#44 SC-001) | - |
| Time to interactive, cold | 346.2 ms | 295.6 ms–353.4 ms (16.7%) | 360.5 ms | - | - | - |
| Total blocking time, cold | 66 ms | 57 ms–69 ms (18.2%) | 73 ms | - | ≤ 200 ms at 50,000 symbols (#47 SC-002) | - |
| Longest main-thread task, cold | 116 ms | 107 ms–119 ms (10.3%) | 123 ms | 100 ms (gpu) | ≤ 50 ms after first paint at 50,000 symbols (#47 SC-002) | over budget |
| JS heap | 12 MB | - | 12 MB | - | - | - |
| Browser memory, all processes | 558 MB | 558 MB–561 MB (0.5%) | 560 MB | - | ≤ 300 MB at 50,000, ≤ 600 MB at 250,000 (#47 SC-005) | - |
| Frame at rest, p50 | 16.7 ms | - | 16.7 ms | - | - | - |
| Frame at rest, p95 | 16.7 ms | 16.7 ms–16.8 ms (0.6%) | 16.7 ms | 17 ms (gpu) | - | within |
| Frame at rest, max | 16.8 ms | 16.8 ms–33.4 ms (98.8%) | 16.8 ms | - | - | - |
| Pan and zoom frame, p50 | 16.7 ms | - | 16.7 ms | - | - | - |
| Pan and zoom frame, p95 | 16.7 ms | 16.7 ms–16.8 ms (0.6%) | 16.8 ms | 33 ms (gpu) | ≤ 16.7 ms at 50,000, ≤ 33 ms at 250,000 (#46 SC-001) | within |
| Pan and zoom frame, max | 16.8 ms | - | 16.8 ms | - | - | - |
| Search | 26 ms | 13 ms–32 ms (73.1%) | 32 ms | 200 ms (gpu) | - | within |
| Symbol to evidence, first open | 144 ms | 144 ms–208 ms (44.4%) | 158 ms | - | ≤ 400 ms (#45 SC-001) | - |
| Symbol to evidence | 138 ms | 119 ms–177 ms (42%) | 147 ms | - | ≤ 150 ms p95 warm (#45 SC-001) | - |
| Symbol to evidence, requests | 4 | - | 4 | - | 1 (#45 SC-002) | - |
| Edge to evidence | 60 ms | 59 ms–61 ms (3.3%) | 59 ms | - | ≤ 150 ms p95 warm (#45 SC-001) | - |
| Edge to evidence, requests | 2 | - | 2 | - | - | - |
| Map switch | 67 ms | 66 ms–88 ms (32.8%) | 72 ms | 2,000 ms (gpu) | - | within |
| Map switch, first | 104 ms | 84 ms–113 ms (27.9%) | 100 ms | - | - | - |
| Initial JavaScript, gzip | 405 KB | - | 405 KB | - | ≤ 150 KB (#47 SC-001) | - |
| Transferred on a cold load, before data | 1,525 KB | - | 1,525 KB | - | ≤ 250 KB before data (#47 SC-001) | - |
| First contentful paint, warm | 64 ms | 48 ms–64 ms (25%) | - | - | - | - |
| First drawn map, warm | 81 ms | 74 ms–102 ms (34.6%) | - | - | ≤ 300 ms at 50,000 symbols (#47 SC-003) | - |
| Final positions (layout settled), warm | 239 ms | 214 ms–271 ms (23.8%) | - | - | - | - |
| Time to interactive, warm | 235.8 ms | 209.4 ms–266.5 ms (24.2%) | - | - | - | - |
| Total blocking time, warm | 57 ms | 50 ms–69 ms (33.3%) | - | - | - | - |
| Longest main-thread task, warm | 107 ms | 100 ms–119 ms (17.8%) | - | - | - | - |
| JS heap, warm | 37 MB | 36 MB–43 MB (18.9%) | - | - | - | - |
| Browser memory, all processes, warm | 694 MB | 687 MB–720 MB (4.8%) | - | - | - | - |

Cold runs differ by more than 10% on: first_draw_ms, tti_ms, longest_task_ms, symbol_to_evidence_first_ms, symbol_to_evidence_ms, map_switch_cold_ms.

| Bytes, cold load | Raw | Gzip | Transferred |
|---|---|---|---|
| stylesheet (1) | 14 KB | 4 KB | 15 KB |
| script (2) | 1,509 KB | 405 KB | 1,510 KB |
| api (4) | 3,329 KB | 1,278 KB | 1,314 KB |

| API call | Calls | Median | Max |
|---|---|---|---|
| `/api/v1/galaxy` | 1 | 12.5 ms | 22 ms |
| `/api/v1/galaxy/symbol` | 2 | 1.8 ms | 3 ms |
| `/api/v1/snapshots` | 1 | 3.3 ms | 7.6 ms |
| `/api/v1/tools/get_overview` | 1 | 14.8 ms | 25.1 ms |
| `/api/v1/tools/get_relationships` | 3 | 24.5 ms | 84.7 ms |
| `/api/v1/tools/get_symbol` | 2 | 5.6 ms | 19.3 ms |
| `/api/v1/tools/read_evidence` | 3 | 3.3 ms | 18.9 ms |
| `/api/v1/tools/workspace_status` | 1 | 55.1 ms | 63.6 ms |

| Stability (share of map width) | Shared symbols | Median | p90 | Max | Moved > 2% | Moved > 5% |
|---|---|---|---|---|---|---|
| Same snapshot, two fresh profiles | 49,998 | 0.04% | 0.10% | 2.01% | 0.00% | 0.00% |
| Snapshot A, then B (a commit touching four files) | a synthetic galaxy has no commit to change | | | | | |

Over budget: Longest main-thread task, cold.

### Synthetic galaxy, 250,000 symbols (before the merge)

`pnpm bench:observatory --fixture synthetic --nodes 250000 --check`

Measured on 2026-11-27T16:15:10.664Z. Fixture: synthetic galaxy (sha256 5d260d8e18b0), its points mapped to the TypeORM sample @ 3d55188c0dd1256f520143379ecf97f45e71acba (MIT), 250,000 symbols. ProofMesh commit fb2630bd33c56c24bedd26af4fc3dcd3e33f3d13 with uncommitted changes.
Machine: Apple M5 Max, 18 cores, 64 GB, Darwin 25.6.0 arm64; load average 23.44 15.69 16.06 at start, 20.59 18.99 17.57 at end; 7.6 GB free.
Browser: Chromium 158.0.8127.18 (Playwright 1.65.0 pinned build 1254 (headless shell)), headless, viewport 1400×900 @1x. WebGL renderer: ANGLE (Apple, ANGLE Metal Renderer: Apple M5 Max, Unspecified Version).
Medians of 3 cold runs, each in a fresh browser profile and a fresh `proofmesh view`; warm is the Galaxy opened again in the same tab, its layout and HTTP cache kept. The first run on the machine is reported apart.

| Measure | Median | Spread | First run | Budget | Target | Status |
|---|---|---|---|---|---|---|
| First contentful paint, cold | 112 ms | 112 ms–132 ms (17.9%) | 144 ms | - | - | - |
| First drawn map, cold | 241 ms | 240 ms–447 ms (85.9%) | 368 ms | 10,000 ms (gpu) | ≤ 1.0 s at 50,000 symbols (#46 SC-001) | within |
| Final positions (layout settled), cold | 30,807 ms | 30,485 ms–31,069 ms (1.9%) | 31,897 ms | - | ≤ 0.6 s TypeORM, ≤ 1.0 s at 50,000, ≤ 2.5 s at 250,000 (#44 SC-001) | - |
| Time to interactive, cold | 789.1 ms | 662 ms–1,040.9 ms (48%) | 834.7 ms | - | - | - |
| Total blocking time, cold | 259 ms | 235 ms–297 ms (23.9%) | 266 ms | - | ≤ 200 ms at 50,000 symbols (#47 SC-002) | - |
| Longest main-thread task, cold | 280 ms | 274 ms–316 ms (15%) | 298 ms | 100 ms (gpu) | ≤ 50 ms after first paint at 50,000 symbols (#47 SC-002) | over budget |
| JS heap | 26 MB | 26 MB–86 MB (230.8%) | 26 MB | - | - | - |
| Browser memory, all processes | 819 MB | 818 MB–822 MB (0.5%) | 818 MB | - | ≤ 300 MB at 50,000, ≤ 600 MB at 250,000 (#47 SC-005) | - |
| Frame at rest, p50 | 16.7 ms | - | 16.7 ms | - | - | - |
| Frame at rest, p95 | 16.7 ms | 16.7 ms–16.8 ms (0.6%) | 16.7 ms | 17 ms (gpu) | - | within |
| Frame at rest, max | 16.8 ms | - | 16.8 ms | - | - | - |
| Pan and zoom frame, p50 | 16.7 ms | - | 16.7 ms | - | - | - |
| Pan and zoom frame, p95 | 16.7 ms | 16.7 ms–16.8 ms (0.6%) | 16.8 ms | 33 ms (gpu) | ≤ 16.7 ms at 50,000, ≤ 33 ms at 250,000 (#46 SC-001) | within |
| Pan and zoom frame, max | 16.8 ms | - | 16.8 ms | - | - | - |
| Search | 56 ms | 53 ms–60 ms (12.5%) | 58 ms | 200 ms (gpu) | - | within |
| Symbol to evidence, first open | 159 ms | 157 ms–178 ms (13.2%) | 359 ms | - | ≤ 400 ms (#45 SC-001) | - |
| Symbol to evidence | 162 ms | 142 ms–225 ms (51.2%) | 160 ms | - | ≤ 150 ms p95 warm (#45 SC-001) | - |
| Symbol to evidence, requests | 4 | - | 4 | - | 1 (#45 SC-002) | - |
| Edge to evidence | 61 ms | 60 ms–126 ms (108.2%) | 109 ms | - | ≤ 150 ms p95 warm (#45 SC-001) | - |
| Edge to evidence, requests | 2 | - | 2 | - | - | - |
| Map switch | 73 ms | 65 ms–75 ms (13.7%) | 85 ms | 2,000 ms (gpu) | - | within |
| Map switch, first | 101 ms | 98 ms–103 ms (5%) | 113 ms | - | - | - |
| Initial JavaScript, gzip | 405 KB | - | 405 KB | - | ≤ 150 KB (#47 SC-001) | - |
| Transferred on a cold load, before data | 1,525 KB | - | 1,525 KB | - | ≤ 250 KB before data (#47 SC-001) | - |
| First contentful paint, warm | 60 ms | 60 ms–64 ms (6.7%) | - | - | - | - |
| First drawn map, warm | 131 ms | 123 ms–131 ms (6.1%) | - | - | ≤ 300 ms at 50,000 symbols (#47 SC-003) | - |
| Final positions (layout settled), warm | 521 ms | 518 ms–550 ms (6.1%) | - | - | - | - |
| Time to interactive, warm | 517.7 ms | 515.2 ms–545.5 ms (5.9%) | - | - | - | - |
| Total blocking time, warm | 277 ms | 267 ms–298 ms (11.2%) | - | - | - | - |
| Longest main-thread task, warm | 316 ms | 308 ms–332 ms (7.6%) | - | - | - | - |
| JS heap, warm | 51 MB | 50 MB–74 MB (47.1%) | - | - | - | - |
| Browser memory, all processes, warm | 1,125 MB | 1,097 MB–1,130 MB (2.9%) | - | - | - | - |

Cold runs differ by more than 10% on: fcp_ms, first_draw_ms, tti_ms, tbt_ms, longest_task_ms, symbol_to_evidence_first_ms, symbol_to_evidence_ms.

| Bytes, cold load | Raw | Gzip | Transferred |
|---|---|---|---|
| stylesheet (1) | 14 KB | 4 KB | 15 KB |
| script (2) | 1,509 KB | 405 KB | 1,510 KB |
| api (4) | 16,830 KB | 6,912 KB | 6,949 KB |

| API call | Calls | Median | Max |
|---|---|---|---|
| `/api/v1/galaxy` | 1 | 45.6 ms | 76.5 ms |
| `/api/v1/galaxy/symbol` | 2 | 2.4 ms | 60.3 ms |
| `/api/v1/snapshots` | 1 | 4.4 ms | 5.7 ms |
| `/api/v1/tools/get_overview` | 1 | 18.9 ms | 36.6 ms |
| `/api/v1/tools/get_relationships` | 3 | 31.2 ms | 61.5 ms |
| `/api/v1/tools/get_symbol` | 2 | 7.3 ms | 19.8 ms |
| `/api/v1/tools/read_evidence` | 3 | 6.9 ms | 78.5 ms |
| `/api/v1/tools/workspace_status` | 1 | 72 ms | 221.9 ms |

| Stability (share of map width) | Shared symbols | Median | p90 | Max | Moved > 2% | Moved > 5% |
|---|---|---|---|---|---|---|
| Same snapshot, two fresh profiles | 249,990 | 0.03% | 0.08% | 0.87% | 0.00% | 0.00% |
| Snapshot A, then B (a commit touching four files) | a synthetic galaxy has no commit to change | | | | | |

Over budget: Longest main-thread task, cold.
