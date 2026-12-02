# Graph benchmark: ProofMesh vs Graphify

Thirteen code-graph questions an agent asks (callers, implementers, importers, dependents, call paths, type users,
dead code, cycles, entry points, hubs), asked of both tools on a copy of the Orbit repository at commit `5bd5dffa`
(874 TypeScript files in its tsconfig program). Ground truth comes from the TypeScript compiler's own checker, not
from either tool. Both tools run offline: Graphify code-only (`graphify update`, no model call), ProofMesh with no model.

## Run it

From the root of this clone:

```sh
pnpm install --frozen-lockfile && pnpm build
rm -rf .bench-data                      # only for a cold ProofMesh build; the benchmark never uses the default data directory
sh bench/graph-bench/run-all.sh [<orbit-clone-or-url> [<copy-dir>]]
```

- `<orbit-clone-or-url>` defaults to `https://github.com/QuintinBotes/orbit.git` (public); a local
  clone works too. It is cloned once into `<copy-dir>` (default `$TMPDIR/graph-bench-orbit`) and checked out at
  `5bd5dffa`, the commit `questions.json` names symbols at.
- Never pass a working checkout as `<copy-dir>`: `incremental.sh` edits two files there and restores them with
  `git checkout`.
- Needs Node 22.13+, `graphify` on `PATH` (`uv tool install graphifyy`; results below are 0.9.108), `sqlite3`, git,
  and `/usr/bin/time` (peak memory). `PM_DATA_DIR` moves ProofMesh's data directory (default `.bench-data/` here).
- It takes about five minutes. Everything it writes goes to `out/` and `.bench-data/`, both ignored by git.

| File | What it does |
|---|---|
| `run-all.sh` | Clones and pins the copy, times both full builds, then runs the three steps below |
| `truth.mjs` | Ground truth from the TypeScript checker: symbols, calls with call-site lines, references, resolved imports (static and `import()`), heritage clauses. `node truth.mjs <repo> <out.json>` |
| `questions.json` | The 13 questions and their targets |
| `run.mjs` | Asks each question of Graphify (CLI over `graphify-out/graph.json`) and ProofMesh (MCP in its default lean envelope, paging to the end), scores recall and precision against the truth, reports each answer's bytes (the symbol lookup apart) and bytes per correct row, and writes `out/results.md`, `out/results.json` and every raw answer under `out/raw/` |
| `incremental.sh` | Rebuild cost: no change, a one-function edit to a widely imported file and a leaf file, and each revert |
| `mcp-client.mjs` | A minimal MCP stdio client that times each call |
| `pm` | The ProofMesh CLI from this clone, pointed at the benchmark's data directory |
| `run-lang.sh`, `go-truth.py`, `scip_truth.py`, `go_callers.py`, `ask.mjs` | The per-language run (Go, Java, Python, Ruby, C and Rust): compiler facts, truth per question class, MCP answers and scores. See the last section |

## Results (2026-11-15)

Graphify 0.9.108; ProofMesh 0.1.0 from this repository; truth: TypeScript 6.0.3 checker; macOS, Node 26.13.1.

| Question class | Q | ProofMesh | Graphify |
|---|---|---|---|
| Direct callers, recall | Q1 | **96%** | 78% |
| Instance-method callers, recall | Q2 | **83%** | 17% |
| Interface-method callers, recall | Q3 | 0% | **56%** |
| Classes implementing an interface | Q4 | 0% | **100%** |
| Files importing a file | Q5 | unreachable through any agent tool | **100%** |
| Transitive dependents of a file | Q6 | unreachable through any agent tool | **99%** |
| Callers up to 3 hops | Q7 | **100%** | 77% |
| Shortest call path | Q8 | **correct** (5 hops) | wrong: 3 hops that follow imports |
| Files using a type | Q9 | 0% | **100%** |
| Full build | | 50 s, 1.6 GB peak | **29 s, 0.3 GB** |
| Rebuild after a one-function edit | | 27–59 s (re-analyses 902 of 905 files) | **12–19 s** |
| Disk | | 254 MB, plus 157 MB per rebuild (2026-12-01: 608 MiB, plus 2 to 18 MiB per rebuild, see "Disk per rebuild") | **20 MB** |
| Answer size | | ~15x larger, some rows without line numbers | **smaller** |
| Time per question | | **10–220 ms** | 0.5–3.3 s |

"Unreachable" means the right answer exists in ProofMesh's snapshot but no MCP tool gets there: the module symbol
`find_symbols` returns has no import edges, and the `file_` id that has them is returned by no tool. `run.mjs` looks
that id up in the snapshot to show the data is there (Q5 then scores 100%); `analyze_impact` refuses a `file_` id, so
Q6 scores 0%. Since #40, `run.mjs` asks Q5 and Q6 by path through MCP only (see the 2026-11-20 results below). Q10–Q12 have no tool in either product; `run.mjs` computes them from `graph.json` and from the sealed
snapshot, so they measure the data, not an agent's reach:

| Q | Question | ProofMesh R / P (from snapshot) | Graphify R / P (from graph.json) |
|---|---|---|---|
| Q10 | Dead top-level functions | 100% / 4% | 75% / 6% |
| Q11 | Files in an import cycle | 100% / 100% | 78% / 100% |
| Q12 | Entry points (modules nothing imports) | 100% / 89% | 100% / 100% |

The per-question table `run.mjs` prints (recall / precision, milliseconds, answer bytes, MCP calls, whether every row
cites a file and line):

| Q | kind | truth | Graphify R / P | ProofMesh R / P | Graphify ms / bytes | ProofMesh ms / bytes / calls | file:line G / P |
|---|---|---|---|---|---|---|---|
| Q1 | callers | 23 | 78% / 100% | 96% / 100% | 831 / 1107 | 162 / 18369 / 2 | y / y |
| Q2 | callers | 12 | 17% / 100% | 83% / 77% | 1310 / 192 | 40 / 33619 / 2 | y / y |
| Q3 | callers | 9 | 56% / 100% | 0% / - | 950 / 367 | 12 / 783 / 1 | y / n |
| Q4 | implementations | 7 | 100% / 100% | 0% / - | 1198 / 510 | 23 / 1829 / 2 | y / n |
| Q5 | importers | 60 | 100% / 100% | 100% / 100% | 1246 / 4123 | 16 / 28180 / 2 | y / y |
| Q6 | dependents | 453 | 99% / 100% | 0% / - | 1026 / 38953 | 17 / 1210 / 2 | y / n |
| Q7 | transitive_callers | 101 | 77% / 99% | 100% / 100% | 1317 / 4503 | 20 / 23463 / 2 | y / n |
| Q8 | path | - | invalid 3 hops (shortest 5) | valid 5 hops (shortest 5) | 3316 / 256 | 44 / 16351 / 3 | n / n |
| Q9 | type_users | 68 | 100% / 99% | 0% / - | 911 / 7000 | 10 / 1823 / 2 | y / n |
| Q10 | dead_code | 4 | 75% / 6% (graph) | 100% / 4% (graph) | 7 / 0 | 22 / 0 / 0 | n / n |
| Q11 | cycles | 40 | 78% / 100% (graph) | 100% / 100% (graph) | 5 / 0 | 26 / 0 / 0 | n / n |
| Q12 | roots | 8 | 100% / 100% (graph) | 100% / 89% (graph) | 13 / 0 | 111 / 0 / 0 | n / n |

Call sites (file:line): Q1 ProofMesh 100% / Graphify 78%; Q2 100% / 4%; Q3 - / 26%.

Peak memory is the largest single process `/usr/bin/time` reports (for ProofMesh, the TypeScript adapter, about
1.5 GiB). Disk is `du -sh` of the data directory and of `graphify-out/`.

Two reruns of `run-all.sh` on 2026-11-16, each with a new data directory, reproduced every recall, precision and byte
figure above (ProofMesh sealed the same snapshot id each time). Times varied on the same machine: full build Graphify
19 s (307 MB), ProofMesh 30–33 s (1.6 GB); rebuild after an edit Graphify 12–22 s, ProofMesh 25–52 s; ProofMesh's data
directory grew 161–224 MB per rebuild (before #428 kept older snapshots as deltas; see the next section for the figure now). Compare times as the median of several runs.

## Disk per rebuild (2026-12-01, #626)

`incremental.sh` now prints, for each ProofMesh rebuild, the data directory's size and what that rebuild added (`du -sk`, from the cold build's size). Target (#626): a one-edit rebuild adds under 5% of a cold snapshot. Same Orbit copy at `5bd5dffa`, a new data directory, the build of this branch, macOS, run beside a full test run (times are inflated; sizes are not):

| Rebuild | Before (README of 2026-11-15, no deltas) | Now |
|---|---|---|
| Cold build | 254 MB (an earlier build) | 608 MiB (432 MiB sealed snapshot, 174 MiB evidence and fact objects, 2 MiB caches) |
| No change | not recorded | +1 MiB |
| One-function edit to `src/core/hash.ts` (imported everywhere) | +157 to 224 MB | +17 MiB (2.9% of the cold data directory) |
| One-function edit to a leaf file | +161 to 224 MB | +18 MiB (2.9%) |
| Revert of either | not recorded | -13 to -14 MiB (the whole file is rebuilt smaller) |
| Ten one-line edits to a leaf file, one after another | not recorded | +2 MiB (5 times), +18 MiB (4 times), -30 MiB (once: a full rebuild, whose file is smaller) |

What was duplicated: every snapshot was a full 440 to 470 MiB SQLite file, and evidence and fact objects were already content-addressed, so they were shared. Since #428 only the newest snapshot stays whole and each older one is a gzip delta of about 150 KiB (`<id>.delta`); a rebuild adds that, about 110 KiB of new objects, and about 1.9 MiB of per-snapshot cache (Galaxy 0.4 MiB, its id list 0.7 MiB, one terrain payload 0.4 MiB, patch side file). The rest of a rebuild's growth is the new whole file being 3 to 11 MiB larger than the one it replaced when it was patched from it (the copy's b-trees take the new rows unevenly); `du` shows that in 16 MiB steps on this volume, hence 18 MiB on some edits and 2 MiB on the others. That is 0.7% to 2.4% of the sealed file, within the 5% target. The cache of a retired snapshot was never deleted; `proofmesh gc` now deletes it (FR4403).

## Where a one-edit rebuild spends its time (2026-12-01, #625)

Target (#625): a one-function edit rebuilds in under 1 s. **Not met**: the work that was proportional to the whole repository and is now proportional to the change saves about 3 s of the 16.6 s median on this machine, and one stage that cannot be proportional (below) is 4.8 s of the remaining 13.6 s.

`bench/graph-bench/incremental.sh` now also edits both files in place (a comment line inside the first function: the body changes, the declarations after it move, nothing is added) and times the edit and its revert as `proofmesh-body-edit-<file>` and `proofmesh-body-revert-<file>`. The appended-function edits above leave the revert deleting a symbol, which a patch refuses (a whole build, 25 to 30 s on this machine), and the next edit then patches a snapshot that still holds the probe and is a whole build too; these in-place edits and their reverts all patch.

Same Orbit copy at `5bd5dffa`, macOS, 18 CPUs, Node 26.13.1. A is `main` before this change, B is this branch; each pair ran back to back, `index --timings`, an in-place edit to `src/core/hash.ts` (imported everywhere) and one to `src/cli/commands/repair.ts` (a leaf), five of each per arm. **The machine was shared with other agents: 1-minute load 15.7 to 32.7 on 18 CPUs, so every wall time is two to four times what a quiet machine gives.** Compare the stages within the table, not against another session.

| Stage | A median ms [range] | B median ms [range] |
|---|---|---|
| discover, capture, prepare | 490 [235-3,665] | 440 [243-1,306] |
| initialize typescript (programs 1.1 s, declarations 1.6 s, outlines 0.2 s, cache units 0.4 s, at load 6 to 8) | 4,973 [3,624-16,147] | 4,783 [3,792-5,234] |
| initialize build and syntax | 856 [637-1,938] | 738 [595-922] |
| analyze (typescript, build, syntax) | 1,823 [1,133-3,839] | 1,971 [1,113-4,151] |
| write (all stages) | 2,755 [1,527-3,235] | 3,114 [1,568-16,100] |
| check: validate | 1,884 [1,503-7,504] | 392 [302-1,232] |
| check: aggregates | 166 [133-695] | 163 [123-845] |
| check: analyze | 360 [308-1,449] | 82 [62-1,775] |
| check: summary and census | 780 [590-5,179] | 616 [471-1,022] |
| seal | 378 [292-4,059] | 424 [283-723] |
| terrain (Observatory cache) | 2,166 [1,768-10,205] | 0 [0-1] (a detached process builds it) |
| total | 16,620 [12,921-47,939] | 13,581 [8,660-24,510] |

Medians of the stage rows are over the runs that patched in one pipeline (10 for A, 9 for B: one B run started from a base the patch refused). Wall time per edit kind, median of 5 [range] in ms: hash.ts A 17,082 [13,693-48,536], B 15,987 [8,906-57,013]; repair.ts A 16,812 [13,155-28,760], B 13,719 [10,660-24,779]. The spread is the load, not the code: read the stages.

What changed: `validate` of a patched snapshot checks the rows written since the copy instead of every row (FR5800), the Galaxy layout runs in a detached process (FR5801), planner statistics are refreshed from a sample and the summary reads the unresolved assertions once (FR5802). A patched snapshot equals a clean index of the same tree: the normalised dump digest and every `meta` row are identical (hash.ts edit `a53a2c46...`, leaf edit `4d1108f2...`), the TypeScript adapters' peak memory is unchanged (889 MiB, 67 MiB, 61 MiB).

What is still proportional to the repository, and why: the TypeScript adapter builds every program, indexes every declaration with the type checker, hashes every outline and computes every file's cache unit before it can say which files changed (4.8 s here). That needs a persisted per-file index and a program over the changed files' closure alone, which is a redesign of the adapter's incremental mode, not a tuning of this path. The 1 s target and the 2 s hook need it; the plugin hook itself returns at once and starts the index after a 4 s quiet period (`PROOFMESH_HOOK_QUIET_MS`).

## The TypeScript adapter's share of a one-edit rebuild (2026-12-01, #687)

Same Orbit copy, an in-place edit to `src/core/hash.ts` (a comment line in its first function), `index --timings`. A is `main` at `38ca0dce`, B is this change; each run is a new edit, A then B on the same tree, each arm with its own data directory, so every run patches. Five pairs, 1-minute load 6.2 to 7.7 on 18 CPUs.

| Stage | A median ms [range] | B median ms [range] |
|---|---|---|
| adapter: create programs | 1,254 [1,081-1,367] | 1,202 [1,174-1,260] |
| adapter: declarations | 1,998 [1,880-2,102] | 1,139 [1,093-1,174] |
| adapter: outlines | 212 [206-251] | 210 [200-221] |
| adapter: cache units | 409 [385-467] | 411 [387-475] |
| initialize typescript | 3,988 [3,727-4,294] | 3,123 [2,984-3,259] |
| total | 8,070 [7,892-8,719] | 7,138 [6,926-8,001] |

What changed: a CPU profile of `initialize` showed a second of the declarations phase in building and looking up a navigation key (`file|pos|end|kind`, the file found by walking each node up to its source file) for every syntax node; only a dozen node kinds can be navigation declarations, so the key is now built for those alone (FR6500). B's patched snapshot, A's patched snapshot and a cold index of the same tree with B have the same normalised dump digest (`14331ca0...`). The adapter's peak memory in the last pair was 1.0 GiB for A and 801 MiB for B.

What is left (3.1 s) and why the other designs were not built:

- **Per-file declarations persisted by content hash (#687's proposal), or a program over the changed files' closure alone.** A declaration's `signature` is printed by the type checker, and how a type prints (the order of a union's members) follows the order the checker created types in, across every file; the adapter re-indexes every file's declarations on each run and keys each cache unit by them for that reason (see `globalSites` and `has()` in `adapters/typescript/src/main.ts`). Declarations reused from another run, or computed in a program holding only some files, can print differently from a cold index, which breaks the byte-identical snapshot. TypeORM-style tables and routes are also declared at their first site in index order over every file.
- **A warm adapter process.** Rebuilding a program from the previous one after a one-file edit takes 4 ms instead of 0.97 s (a TypeScript `createProgram` with `oldProgram` on this copy), so a process that stays alive between indexes would save about 1 s more. Its checker must still be new and every declaration indexed again to stay byte-identical, so declarations, outlines and cache units (1.8 s) remain. It needs a process that outlives `proofmesh index` (the plugin hook starts one per edit), restart on a `tsconfig`, `package.json` or lockfile change, crash isolation from the index (D13), and a memory budget for an idle process; that is a lifecycle change to the adapter host for about 1 s, left for a decision.
- The rest of a one-edit rebuild (about 4 s here) is outside this adapter: replaying 1,065 files' cached facts in `analyze typescript` (0.6 s), the syntax adapter (0.9 s), write (0.8 s), check (0.9 s) and seal (0.3 s).

## Where a cold index spends its time (2026-12-01, #624)

`proofmesh index --timings` prints the milliseconds of each stage; `run-all.sh` runs the Orbit build with it and appends the block to `out/build.txt`. The table is the TypeORM parity fixture (`bench/parity/fixture.sh`: 512 files, 505 indexed, 7,033 symbols), a new data directory each run, TypeScript adapter, Node 26.13.1, macOS. Median of 5 cold runs, with the range in brackets. The machine was shared with other agents, so wall times swing by 2 to 3 times between sessions (load average 45 to 65): compare stages within one column, and `cpu` (user plus system seconds of the process tree) across them.

| Stage | Median ms [range], loaded session | Median ms [range], quieter session |
|---|---|---|
| discover | 165 [95-608] | 53 [44-182] |
| capture | 2,726 [798-6,887] | 175 [121-626] |
| prepare | 414 [202-1,221] | 58 [47-310] |
| initialize typescript | 2,032 [1,266-2,113] | 1,194 [1,149-3,187] |
| initialize build | 286 [185-760] | 114 [112-229] |
| analyze typescript | 13,496 [8,748-27,356] | 3,112 [2,908-9,257] |
| analyze build | 238 [130-2,286] | 70 [64-168] |
| write: relationships | 1,694 [1,453-11,244] | 1,098 [730-6,981] |
| write: the other eight stages (sum of medians) | 8,818 | 1,842 |
| check (validate, aggregates, analyze, summary and census) | 1,221 | 639 |
| seal (replay facts, publish, patch record, cache prune) | 1,854 | 938 |
| terrain payload (Observatory cache) | 1,637 [901-7,057] | not timed |
| total wall of the stages | 39,096 [25,227-80,161] | 11,444 [8,155-27,155] |
| cpu seconds | 15.9 [15.6-18.5] | 12.5 [11.8-17.9] |
| peak resident set, largest process (MB) | 367 [361-372] | 369 [364-377] |

(The quieter column predates the finer check, seal and terrain stages, so its check and seal figures are the old whole-phase ones and its other write stages are the same stages.) The TypeScript adapter's own phases, in one run of the quieter session: create programs 0.7 s, declarations 1.2 s, outlines 0.1 s, cache keys 0.7 s, analysis 3.5 s.

Where it goes: the adapter's program creation, declaration and per-file analysis is about 40% of a quiet run, and it runs before anything is written, one stage after another, on one thread. Writing the facts (relationships, grouped imports, documentation comments, relationship sites, body hashes, metrics, search terms and indexes) is a quarter, validation, sealing and the Terrain layout the rest. Memory is within the 400 MB target (largest process 367 MB). The 3 s target is not met: a quiet run is about 10 s on this machine, and the stages that would have to shrink to reach 3 s (the adapter's own work, then the serial write) cannot be parallel inside the current design without holding more of the result in memory. Changes tried and not kept, because the five-run medians did not separate from the noise: one catalog commit per progress report instead of two, and one directory creation per directory in capture.

### What overlaps now (2026-12-01, #624, FR3700 to FR3702)

The metrics process starts once every file has its status and is sent up to 8 MB of source text ahead of its answers, so it counts while the index writes documentation comments, relationship sites and body hashes; the fact cache's objects are fsynced from the end of analysis instead of at the seal; search terms work out each distinct token's terms once per fill; body hashes trim line ends without a regular expression. Same fixture, five runs of each build interleaved (A B, B A, ...) in one session on a machine loaded by other work (load average 51 to 98), so whole-index times swing by 2 times between neighbouring runs: compare the stages these changes touch, and the host's CPU per stage (`process.cpuUsage()` around each stage, measured for this table only), which load moves far less. Every run sealed the same snapshot (`snap_8be327147984ec15ec6c5aca`) and the same `sqlite3 .dump` digest.

| Stage | Before, median ms [range] | After, median ms [range] |
|---|---|---|
| write: metrics | 3,069 [1,811-3,848] | 1,503 [930-2,658] |
| write: body hashes | 1,322 [776-1,710] | 893 [571-1,455] |
| write: search terms | 1,859 [754-2,891] | 1,370 [761-1,952] |
| write: file status (now also reads the spans and starts metrics) | 12 [8-46] | 241 [120-382] |
| seal: replay facts (now only waits on fsyncs already running) | 1,128 [808-2,582] | 430 [13-720] |
| seal (all four stages) | 2,012 [1,060-3,341] | 835 [573-3,978] |
| host CPU, write: search terms | 479 [441-529] | 339 [326-350] |
| host CPU, write: body hashes | 313 [309-344] | 216 [209-243] |
| host CPU, seal: replay facts | 155 [105-170] | 23 [14-120] |
| host CPU, whole index | 8,018 [7,668-8,830] | 7,802 [7,338-8,652] |
| total wall of the stages | 57,449 [31,578-64,199] | 55,875 [50,517-70,297] |
| cpu seconds, process tree | 17.9 [17.2-18.6] | 17.9 [17.4-18.7] |
| peak resident set, largest process (MiB) | 364 [363-374] | 363 [359-373] |

Tried and not kept: asking the TypeScript adapter for its next 20-file piece while the host parses, caches and writes the last one. It shortened `analyze typescript` (15.1 s to 12.5 s median in a loaded A/B, with the adapter's own analysis unchanged) and sealed the same snapshot, but with no idle gap between requests the adapter's heap grows further before V8 collects it: its peak went from 346 to 379 MiB to 381 to 399 MiB in the index, and to 389 to 413 MiB when driven directly at full speed (four pieces ahead: 410 to 446 MiB). That is past the 400 MB ceiling, and V8 flags (`--max-semi-space-size=2`, `--heap-growing-percent=15`, `--optimize-for-size`) and smaller reply writes did not bring it back.

### TypeScript analysis in two processes, adapters loading together (2026-12-02, #624, FR8300 to FR8304)

Where a cold index of the TypeORM parity fixture spends its time on a machine with CPU to spare (load 10 to 15 on 18 CPUs, `--timings`, before this change): capture 0.12 s, initialize typescript 1.0 s (programs 0.5, declarations 0.4), analyze typescript 2.8 to 3.7 s (the adapter's own analysis 3.4 s, almost all of it the type checker), write 3.0 s (relationships 1.0, the other eight stages 2.0, one SQLite writer), check 0.9 s, seal 0.5 s, terrain 0.7 s: 8 to 8.6 s, host CPU 5.4 s of it. A CPU profile of the TypeScript adapter has 3.4 s in `typescript.js` and 0.8 s in garbage collection; the host's is SQLite inserts (about 400k rows), the quick and foreign-key checks, and the Terrain force layout.

Two changes: helper processes of the TypeScript adapter analyse a share of each batch's 20-file chunks (a first index starts them beside the adapter's own load; a patch or a mostly cached index sends them away), and every adapter is started and asked to initialize at once. Files analysed in another process, in another order or in other chunks give the same bytes (checked on this fixture by analysing its 26 batches in order, in reverse and a third of them alone), and the sealed snapshot has the same id and normalized dump digest (`e143df86b7340462`) as before, for one, two, three and four processes. Six pairs, old and new interleaved on the same data directory layout, a new data directory each, the default of two processes; the load swung from 20 to 40 because other agents were running, so the first four pairs were slow in both arms:

| Stage | Before, median ms | After, median ms |
|---|---|---|
| initialize, both adapters (`--timings` now shows the wait under `initialize build`) | 1,527 | 1,624 |
| analyze typescript | 8,807 | 6,744 |
| wall, whole index | 22,500 | 22,200 |
| wall, the two runs at load 26 to 38 | 10,460 and 13,160 | 9,160 and 8,800 |
| cpu seconds, process tree | 16.0 | 19.3 |
| peak resident set, largest process (MiB) | 365 | 358 |

With CPU to spare, analysis takes 2.8 s with one process, 2.1 s with two, 2.0 s with three and 1.8 s with four (3.4 s of CPU spread over them, each also loading the project for 1.1 s); the wall of the whole index fell from 8.4 to 7.6 s, 7.6 s and 7.7 s, and the CPU rose from 11.1 s to 14.2, 18.5 and 21.0 s. That is why two is the default. When the machine is busy the extra CPU takes back what the parallelism gave, and the wall is unchanged.

Why it is still not 3 s: initialize (1.0 s) and the writes, checks, seal and Terrain after analysis (about 5 s, one thread and one SQLite writer) are serial and do not shrink with more adapter processes. The Terrain layout (0.7 s) is laid out before the index returns by FR5801; the sealed-snapshot checks run over every row by FR5800. The one-edit rebuild of #625 is 4.5 to 6 s on the same fixture, 2.0 to 2.4 s of it the TypeScript adapter's initialize, which the helpers do not touch; it needs the persisted per-file index of #687 or a warm adapter process.

### Write and check stages (2026-12-02, #624, FR8770 to FR8772)

A profile of the host over a cold index of the TypeORM parity fixture (`node --cpu-prof`, quiet machine) put most of `write: relationships` in SQLite inserts, and most of those in the CHECK constraints: an insert rebuilds each constraint's `IN` list for every row (`EXPLAIN` shows 57 `IdxInsert` into ephemeral tables per assertion row), which cost 0.21 s of 0.29 s for the 43,326 assertions alone. A whole build now writes with `ignore_check_constraints` and checks every row once in the `quick_check` it already ran before the seal (FR5800), with the constraints back on. The other finding: work started before the write stages to run beside them did not run, because those stages hold the main thread with no `await` between them. The fact cache's fsyncs, started as analysis ended (FR3701), all ran at `seal: replay facts`; each batch's fsyncs now start when the batch is written, during analysis. The metrics process (FR3700) has the same cause and is not fixed here: it had answered 0 of 335 files when `write: metrics` began, so that stage is the whole metrics run.

Five pairs, before and after interleaved (A B, B A, ...), a new data directory each, `--timings` for wall and the host's CPU per stage in a second run of each; the load was 14 to 45 on 18 CPUs, so only the stages these changes touch separate from the noise. All ten runs sealed the same file (`sha256 08650ddd...`).

| Stage | Before, median ms (host CPU) | After, median ms (host CPU) |
|---|---|---|
| write: relationships | 1,097 (1,167) | 745 (708) |
| write: grouped imports (holds the relationships commit) | 266 (266) | 271 (220) |
| write: documentation comments | 393 (382) | 332 (297) |
| write: metrics | 500 | 550 |
| check: validate | 448 (499) | 473 (514) |
| seal: replay facts | 453 (517) | 20 (19) |

Tried and not kept: `synchronous = OFF` and `journal_mode = MEMORY` on the staging file after analysis (three rounds each, no stage moved beyond the noise: APFS fsyncs are cheap and the commits are memory copies), `PRAGMA threads = 4` for the deferred index builds (214 to 199 ms in isolation), and starting the metrics process before the relationships are written (it gets no input until `finish()` either way).

## Results after #40 (2026-11-20)

Q5 and Q6 asked by path through MCP only: `get_relationships` with `path`, `direction: in`, `types: [imports]`, and
`analyze_impact` with `paths`, `types: [imports]`, `max_depth` 12 and `max_bytes` 1 MiB (it does not page). No snapshot
lookup remains for either. Same commit, same Graphify; one run on a shared, loaded machine, so times are not comparable.

| Q | ProofMesh R / P | ProofMesh ms / bytes / calls | Graphify R / P |
|---|---|---|---|
| Q5 importers (60) | **100% / 100%** | 43 / 28006 / 1 | 100% / 100% |
| Q6 dependents (453) | **100% / 100%** | 702 / 136916 / 1 | 99% / 100% |
| Q11 cycles (40, from snapshot) | 100% / 100% | | 78% / 100% |
| Q12 entry points (8, from snapshot) | 100% / **100%** (was 89%: `import()` is now recorded) | | 100% / 100% |

Every other row reproduced its earlier recall and precision. The Orbit snapshot's unresolved imports fell from 1,571
to 23: built-ins resolve to `node:<name>`, 17 JSON schema imports are `not_indexed`, 2 `import()` calls have computed
specifiers, and 4 imports in test fixtures do not resolve. Q6's answer is 3.5x Graphify's bytes; lean rows are #41.

## Lean answers (2026-11-20, #41)

`run.mjs` now asks ProofMesh in its default MCP envelope, lean: one `name path:line` row per result. It reports the bytes of
the answering call(s), the symbol lookup apart (Graphify's is not counted either), and bytes per correct row. A row is correct
when what it states is true: for a caller question a true caller at a true call site, otherwise the caller, implementer, file
or dependent it names. ProofMesh lists a caller once per call site, Graphify once per caller. Same Orbit copy, same sealed
snapshot as above; Graphify 0.9.108.

| Q | ProofMesh answer bytes / calls | lookup bytes | correct rows G / P | bytes per correct row G / P | ProofMesh within 2x | file:line G / P |
|---|---|---|---|---|---|---|
| Q1 callers | 1,271 / 1 | 144 | 18 / 24 | 62 / 53 | 0.85x | y / y |
| Q2 instance-method callers | 2,298 / 1 | 623 | 2 / 44 | 96 / 52 | 0.54x | y / y |
| Q5 importers | 2,029 / 1 | 192 | 60 / 60 | 69 / 34 | 0.49x | y / y |
| Q7 callers to 3 hops | 5,781 / 1 | 133 | 78 / 101 | 58 / 57 | 0.98x | y / y |
| Q8 call path | 308 / 1 (Graphify 256) | 277 | - | - | 308 ≤ 512 bytes | n / y |
| Q3, Q4, Q6, Q9 | pending #39 and #40, which make them answerable | | | | | |

Q8's answer names every hop as `name path:line`, so the path needs no `get_symbol` per node. Per correct item rather than
per row, Q2 is 230 bytes against Graphify's 96 (2.4x): its 12 callers make 47 calls, and Graphify lists one site per caller
(4% of the call sites). The other questions are within 2x either way (Q1 58 / 62, Q5 34 / 69, Q7 57 / 58).

## Dead code, cycles, entry points and hubs through tools (2026-11-27, #34)

`run.mjs` now asks Q10 to Q12 of `find_unused`, `find_cycles` and `find_entry_points`, and a new Q13 (the ten symbols with the
most distinct callers and referrers in the truth) of `find_hubs`, over MCP from a second server started with `--tools extra`, so
the default listing the first server measures is unchanged. Nothing is read from the snapshot's SQL. Graphify's answers are
still computed from `graph.json` (Q13 the same way: distinct sources per target over its use relations). Same Orbit copy and
sealed snapshot (`snap_7be31f93fdcb4923d3b72b56`); Graphify 0.9.108.

| Q | Question (tool call) | ProofMesh R / P | ms / bytes | Graphify R / P (graph.json) |
|---|---|---|---|---|
| Q10 | Dead top-level functions (`find_unused` kinds function, path_prefix `src/`, rows tagged `unused`) | 100% / 100% | 831 / 4,906 | 75% / 6% |
| Q11 | Files in an import cycle (`find_cycles` path_prefix `src/`, type-only included) | 100% / 100% | 135 / 9,713 | 78% / 100% |
| Q12 | Modules nothing under `src/` imports (`find_entry_points`, rows tagged `not_imported`) | 100% / 80% | 188 / 991 | 100% / 100% |
| Q13 | The ten hubs by fan-in (`find_hubs` top 10) | 7 of 10 | 285 / 910 | 5 of 10 |

- Q10: the four functions the snapshot-SQL answer added (`src/isolation/srt-chromium-preload.d.mts`) are `possibly_used`: a test
  loads the JavaScript module beside them by path and calls them on an untyped value, which an unresolved call by name could
  reach. 48 functions only tests use are `reachable_only_by=test`, not `unused`.
- Q12: the two extras are `src/isolation/srt-chromium-preload.mjs` and its `.d.mts`, which nothing imports (node loads the
  preload by path). The truth's program (`src/**/*.ts`) does not hold either file, so it cannot count them.
- Q7: since #25 the truth counts a call through an interface or base member as reaching the member that implements or
  overrides it, the hop costing no depth (`makeTruth` in `lib.mjs`), as ProofMesh's `analyze_impact` does. The figures above
  are from before that change. On a later Orbit checkout the target's truth grows from 106 to 109 items, the three
  `src/adapters/types.ts` members `startTask`, `collectResult` and `cancelTask`; the table is not re-run here, as the pinned
  Orbit copy is not public.
- Q13: the truth's top ten holds `run-store.ts` `id` and `state` and `context.ts` `run`, properties ranked by their reads; the
  TypeScript adapter records no property read as a reference, so `find_hubs` ranks `OrbitConfig`, `Clock` and the test harness
  `Lab` in their place.

## Orbit entry points and unused functions (2026-11-29)

On Orbit `5bd5dffa`, the TypeScript 6.0.3 program contains eight entry points under `src/`. ProofMesh and Graphify both returned all eight and had no extra in-program roots (100% recall and precision). Both also returned `src/isolation/srt-chromium-preload.mjs` and its `.d.mts` declaration outside the program. Q12 now reports these paths separately in `results.json`. The raw ProofMesh answer still contains all ten rows and takes 991 bytes.

Q10 has no positive examples on this checkout. The previous four candidates all have calls through destructured module exports. The checker identifies two call sites for `recordLaunchMeta`, one for `dirtyPaths`, four for `baseConflict`, and five for `onOutputStreamError`. ProofMesh returned zero rows tagged `unused`. Recall is undefined for this sample. A separate regression fixture contains a known unused export alongside two called exports to exercise recall and precision.

## Symbol identity across renames and moves (issue 7, SC-2)

`node bench/graph-bench/identity-mutation.mjs [<orbit-clone-or-url>] [--n 50] [--seed 7]` clones the same Orbit commit into a temporary directory, renames 25 and moves 25 random top-level functions (one per file, seeded), commits, indexes both trees with `index --rev`, and checks what `compare_snapshots` pairs. It exits 1 on any wrong pair or a paired rate below 95%. Result of 2026-11-24 (seed 7, 3,881 candidate functions in 685 files): 50 of 50 mutated functions paired as `renamed` or `moved` with the right target, 0 wrong pairs among 50 pairs, 0 ambiguous, 0 below the pairing floor. About 80 seconds.

### Go compiler facts for the per-language benchmark

The Go input for #9 is Cobra v1.8.1. The corpus file pins its commit and license, the Go image digest, and the release archives of scip-go and the upstream SCIP reader. Prepare the input once with Python 3, Git, curl and Docker. The pinned container platform is Linux arm64 and requires Docker emulation on other architectures.

```sh
python3 bench/graph-bench/go-truth.py prepare ~/.cache/proofmesh/cobra-v1.8.1
python3 bench/graph-bench/go-truth.py run ~/.cache/proofmesh/cobra-v1.8.1 --out out/go/compiler-facts.jsonl
```

Preparation fetches the corpus, checks the archive hashes and verifies the downloaded Go modules. The second command takes the shared benchmark lock and runs two independent indexer processes with a read-only checkout, a read-only module cache, networking disabled and a 2 GiB container memory limit. Each index is read with the upstream SCIP CLI. The output file is published only after both runs agree.

Each JSON line represents a symbol, a site or a declared relationship. Sites retain the document path, position encoding, SCIP identifier, role bits and source and enclosing ranges. Relationships retain every flag from the indexer. Sorting records preserves repeated occurrences and removes variation in the order of the protobuf records.

On the pinned Cobra checkout both runs produced 37 documents, 3,672 symbol records, 21,617 occurrences and eight declared relationships. The SHA-256 of the JSON lines was `9f43976797cf4b0b052d4bcfcf34d40557fc14560428840ca9cf892a96275a06`. The Go caller scores below use the tracked documents in this artifact. The other question classes and language qualification remain open in #9.


### Go caller scores

From a built checkout, run `sh bench/graph-bench/run-lang.sh go`. The first run prepares Cobra and its pinned tools in `~/.cache/proofmesh/cobra-v1.8.1`. To reuse another prepared cache or write results elsewhere, pass its path and an optional results directory after `go`. The run holds the shared benchmark lock through both offline compiler runs, indexing and scoring. It writes `bench/graph-bench/out/go/results.md` and `results.json`. The lock file names its holder (PID, start time, command). A run waits up to `PROOFMESH_BENCH_LOCK_WAIT` seconds (default 600) for it, printing the holder every minute, then exits non-zero naming the holder; `PROOFMESH_BENCH_LOCK` uses another lock file; a holder exits when its parent process does, so an orphaned run does not keep the lock.

Q1 asks for callers of the function `WriteStringAndCheck`. Q2 asks for callers of the instance method `Command.PersistentFlags`. Each tier gets a fresh data directory and snapshot. The runner verifies the target's key and compiler identity through `get_symbol`, then calls `get_relationships` on that snapshot with tests included. A distinct caller is identified by its path and declaration line. A cited site also has to match the call's path and line on that caller. Repeated site rows count toward the number returned.

| Cobra v1.8.1 | Reviewed callers | Reviewed sites | Syntax callers / sites found | SCIP fidelity callers / sites found |
| --- | ---: | ---: | ---: | ---: |
| Q1, function | 21 | 61 | 21 / 61 | 21 / 61 |
| Q2, method | 39 | 55 | 39 / 55 | 39 / 55 |

There were zero extra callers or sites. The first Q2 syntax run returned zero callers. Following a method’s own receiver recovered 10 callers and 10 sites. Local composite literals raised those totals to 34 callers and 44 sites. Package variables raised those totals to 38 callers and 53 sites. An explicitly typed callback parameter and a chained method result recover the last two sites in `Command.updateParentsPflags`. Both tiers now have 100% precision and recall for callers and sites on Q1 and Q2. The JSON includes the missing and extra locations, basis counts, text payload bytes per relationship answer, query latency, index wall time and peak process RSS as reported by the host. The SCIP column measures fidelity because the adapter and the truth use the same compiler index.

The source review in `reviewed/go.json` identifies every direct invocation of these two targets and its enclosing function in Cobra's pinned source. Compiler references and enclosing declaration ranges agreed on all 116 sites. A discrepancy fails the run so a function used as a value cannot silently enter the call counts. The comparison covers 35 tracked compiler documents. It excludes 625 facts from two generated build-cache documents. The Linux compiler omitted the Windows-only `command_win.go`. These two queries do not qualify either tier for the full language benchmark.


## Go and Java truth for every question class (#9)

`sh bench/graph-bench/run-lang.sh go|java` (optionally followed by a prepared cache directory and a results directory) produces the compiler facts twice offline, derives the truth, indexes the pinned corpus into a syntax and a SCIP snapshot, asks every question through MCP only and writes `out/<lang>/results.md`, `results.json` and `sample.json`. `summary.json` is the part `pnpm check:languages` reads; the committed copy is `results/<lang>.json`. Preparation (`go-truth.py prepare <cache> --lang java`) is the one online step; it needs Docker, Git, curl and Python 3.

| | Go | Java |
|---|---|---|
| Corpus | spf13/cobra v1.8.1, `e94f6d0d` | square/javapoet 1.13.0, `714e05ca` |
| Truth | scip-go 0.2.9, scip 0.10.0 | scip-java HEAD-20260402-1750 (JDK 17, Maven offline), scip 0.10.0 |
| Image | `golang@sha256:1a6d4452...` (linux/arm64) | `sourcegraph/scip-java@sha256:2ad40207...` (linux/amd64) |
| Facts SHA-256, two runs | `9f439767...` | `3156875b...` |

The Java run drops one line from a copy of javapoet's pom (`<compilerId>javac-with-errorprone`) because Error Prone's javac wrapper cannot run on the JDK 17 that the SemanticDB plugin needs, and it skips Checkstyle and the tests. Sources are untouched. Two runs in separate containers gave the same facts (39 documents, 24,370 facts).

Truth is read from the compiler facts alone (`scip_truth.py`), never from ProofMesh:

| Class | Q | Truth |
|---|---|---|
| callers | Q1 function, Q2 instance method, Q3 dispatch | reference occurrences of the target inside the innermost enclosing callable, one row per call site |
| implementers | Q4 | symbols with an `is_implementation` relationship to the target type |
| importers, dependents | Q5, Q6 | a name resolved on a Java `import` line, or a Go import path, to a file of the repository; dependents are the transitive closure |
| callers to 3 hops | Q7 | callers of callers, three levels |
| call path | Q8 | the shortest call path's length, and every compiler call edge to check each hop |
| type users | Q9 | files other than the defining one that reference the type |
| entry points | Q12 | files no file imports |
| tests | Qt | test callables within 3 call hops of the target |

Q7 and Qt ask three targets each (`Q7`, `Q7b`, `Q7c`; `Qt`, `Qtb`, `Qtc`), because one syntax-tier answer depends heavily on how the target is called. A class a corpus cannot ask is `n/a` in `corpus.json` with its reason: Cobra declares no interface of its own (Q3, Q4), and neither corpus has a `main`, so Q12 is the files nothing imports.

Spot check: `reviewed/go-sample.json` and `reviewed/java-sample.json` hold 30 truth rows each, drawn with `random.Random(9)` from every truth row of every question, each with its target and the source line. `agree` is `null` until checked. Q1 and Q2 on Cobra keep their full source review (`reviewed/go.json`).

### Results (2026-11-30)

Per class, over all its questions (callers count distinct callers): hit / returned / expected, then precision and recall. `fidelity` is the SCIP column: the adapter and the truth read the same index.

| Class | Go syntax | Go SCIP fidelity | Java syntax | Java SCIP fidelity |
|---|---|---|---|---|
| callers (Q1 to Q3) | 60/60/60, 100% / 100% | 100% / 100% | 33/39/53, 84.6% / 62.3% | 100% / 100% |
| implementers (Q4) | n/a | n/a | 5/5/5, 100% / 100% | 100% / 100% |
| importers (Q5) | 0/0/11, - / 0% | - / 0% | 0/0/15, - / 0% | 100% / 100% |
| dependents (Q6) | 0/0/11, - / 0% | - / 0% | 0/0/16, - / 0% | 100% / 100% |
| callers to 3 hops (Q7, 3 targets) | 201/201/268, 100% / 75.0% | 100% / 99.6% | 91/91/146, 100% / 62.3% | 99.3% / 100% |
| call path (Q8) | valid, 2 hops (shortest 2) | valid, 2 hops | no path (shortest 6) | valid, 6 hops |
| type users (Q9) | 2/2/33, 100% / 6.1% | 100% / 100% | 0/0/19, - / 0% | 95.0% / 100% |
| entry points (Q12) | 1/35/1, 2.9% / 100% | 3.0% / 100% | 36/39/36, 92.3% / 100% | 100% / 100% |
| tests that reach (Qt, 3 targets) | 140/140/177, 100% / 79.1% | 100% / 99.4% | 86/86/114, 100% / 75.4% | 100% / 100% |

Every syntax row says `inferred` and every SCIP row `observed`. Per target the syntax tier ranges widely: Go Q7 recalls 1.5%, 100% and 99.3%; Java Q7 0%, 100% and 9.1%; Java callers Q2 10% and Q3 20%.

- Go has no import edges in either tier for a package imported by file (Q5, Q6 at 0%), so Q12 lists 33 to 35 files for a truth of one. Java's SCIP tier has them (100%).
- Go's SCIP tier finds all 33 files using `Command` (Q9). Eleven of them (the `*_test.go` files) use it only as a composite literal, `&Command{...}`, which the adapter records as a call to the type (FR168) and now also as a reference to it (FR3054); it found 22 before. The Java syntax tier records no type references.
- Java's SCIP tier returns one extra row in Q7 and Q9 and two extra call sites in Q3: the extra Q7 and Q3 rows are at overriding methods (`ArrayTypeName.emit`, `ParameterizedTypeName.emit`) that the SCIP tier appears to count as calls of the base method, and Q9 includes the defining file's own uses (the Orbit truth excludes it, as here).
- The call sites the truth and the syntax answer both hold are all kept by the SCIP answer (Go 116 of 116, Java 53 of 53).
- Before this change a scip-java index could not be imported: type parameters (`Box#[T]`) and overloaded constructors (`<init>(+1)`) collided on one symbol id (FR3244).

### Python, Ruby, C and Rust (#9)

`sh bench/graph-bench/run-lang.sh python|ruby|c|rust` runs the same pipeline. Preparation (`go-truth.py prepare <cache> --lang <language>`) is again the only online step.

| | Python | Ruby | C | Rust |
|---|---|---|---|---|
| Corpus | pallets/click 8.1.7, `874ca2bc` | sinatra/sinatra 4.1.1, `7b50a1bb` | DaveGamble/cJSON 1.7.18, `acc76239` | indexmap-rs/indexmap 2.2.6, `3f0fffb8` |
| Truth | scip-python 0.6.8 | scip-ruby 0.5.1 | scip-clang 0.4.3 (CMake compilation database) | rust-analyzer 1.100.0 `scip` |
| Image | `sourcegraph/scip-python@sha256:60862...` | `sourcegraph/scip-ruby@sha256:d5563...` | `sourcegraph/scip-clang@sha256:c1ebe...` | `rust@sha256:75d26...` (rust-analyzer from its `rustup` component, pinned by binary hash) |
| Second tier | Pyright (`precise`) | SCIP fidelity | SCIP fidelity | SCIP fidelity |
| Facts SHA-256, two runs | `ac337705...` | `d5ab3b0f...` | `81f75b01...` | `fdd1d4ca...` (`fc66b10d...` before the rustdoc impls, see "Rust: importers, dependents and implementers") |

All four run on linux/amd64 offline, in containers capped at 2 GiB. The corpus file also pins licences (BSD-3-Clause, MIT, MIT, MIT from indexmap's `Apache-2.0 OR MIT`). What differs from Go and Java:

- scip-python, scip-ruby and scip-clang give no symbol kind and no enclosing range. A callable is a symbol ending `).`; its body comes from the language's own parser run in the same container (`extents.py`: Python's `ast`, and a brace matcher for C that ignores comments, strings and preprocessor lines; `extents.rb`: Ruby's Prism). rust-analyzer gives both.
- scip-python needs `src` on the search path for click's tests to resolve `import click`, so the run adds `pyrightconfig.json` with `extraPaths` and `pythonPlatform` `All` to a copy of the checkout (#634: on Linux Pyright treats `assert sys.platform == "win32"` and the like as unreachable and gives no definition for the functions after it, so the 20 functions of click's Windows-only `_winconsole.py` were in no truth, though Python's own parser, `extents.py`, lists each). Python has a semantic adapter, which ProofMesh never replaces with a SCIP index, so its second tier is Pyright (scored as accuracy, against scip-python's truth) and `PROOFMESH_PYRIGHT=off` gives the syntax tier.
- Some producers are not repeatable on their own: scip-clang names a system header's type after the translation unit that met it first and reports macros in some runs only, and scip-ruby reports an instance variable in some runs only. The corpus drops those symbols (`drop_symbols`, and for C references to symbols the index does not define), after which two runs agree.
- Imports come from the index where it has them: a name resolved on a `use`, `mod`, `import` or `from` statement (statements that span lines included) and an `#include`. scip-ruby records nothing for `require` and emits no implementation relationship, so Ruby's imports come from Ruby's own parser and load path and its implementers from Sorbet's symbol table, both run in the same pinned image (see "Ruby: importers, dependents and implementers" below; Rust's impls come from rustdoc, see "Rust: importers, dependents and implementers"). C has no methods, interfaces or dispatch: Q2 to Q4 are `n/a`.
- Tests are `tests/` (Python, C and Rust; Rust's `tests.rs` unit-test modules too) and `test/` (Ruby).

Results (2026-11-30), precision / recall over all questions of a class, as for Go and Java:

| Class, precision / recall | Python syntax | Python Pyright | Ruby syntax | Ruby SCIP fidelity | C syntax | C SCIP fidelity | Rust syntax | Rust SCIP fidelity |
|---|---|---|---|---|---|---|---|---|
| callers (Q1 to Q3) | 97.9% / 98.3% | 97.9% / 98.7% | 100% / 97.7% | 100% / 100% | 98.8% / 100% | 98.8% / 98.8% | 100% / 88.6% | 100% / 100% |
| implementers (Q4) | 100% / 100% | 100% / 100% | 100% / 100% | 100% / 100% | n/a | n/a | n/a | n/a |
| importers (Q5) | 100% / 100% | 100% / 100% | 100% / 100% | 100% / 100% | 100% / 100% | 100% / 100% | 100% / 87.5% | 100% / 56.2% |
| dependents (Q6) | 100% / 100% | 100% / 100% | 100% / 100% | 100% / 100% | 100% / 100% | 100% / 100% | 100% / 83.3% | 100% / 83.3% |
| callers to 3 hops (Q7) | 97.3% / 74.2% | 91.9% / 98% | 100% / 63.6% | 100% / 90.9% | 11.8% / 1.1% | 12.5% / 1.1% | 97.9% / 41.1% | 100% / 99.1% |
| call path (Q8) | no valid path (shortest 7) | valid (shortest 7) | no valid path (shortest 4) | valid (shortest 4) | valid (shortest 3) | valid (shortest 3) | no valid path (shortest 7) | valid (shortest 7) |
| type users (Q9) | 100% / 100% | 100% / 100% | - / 0% | 100% / 100% | - / 0% | 100% / 100% | 75% / 40% | 100% / 100% |
| entry points (Q12) | 0% / - | 0% / - | 84.6% / 100% | 84.6% / 100% | 100% / 100% | 100% / 100% | 0% / - | n/a |
| tests that reach (Qt) | 100% / 44.1% | 96.2% / 73.5% | - / 0% | 100% / 66.7% | 100% / 66.9% | 96.2% / 37.5% | 0% / 0% | 50% / 1.3% |

- A SCIP call is a call site the syntax tier found, resolved through the index, so the SCIP tier's caller recall is capped by the syntax tier's: Ruby 37% against 19%.
- C's SCIP tier first reported its call sites at line 1 of the file (the module), so no caller matched (0 of 85; #437). scip-clang gives no enclosing range and the syntax tier spans a C function at its declarator, so a call in the body fell outside every definition. The importer now takes the caller from the function the syntax tier found the call in, and Q1 is 98.8% / 98.8%.
- Python's Pyright tier recalled 10.5% of the callers of Q1 to Q3 and 18.6% of Q7, and Q8 had no valid path (#633). Pyright was given no `src` search path, so `import click` and `from click.utils import echo` (every test and example) resolved to nothing, and the file imports had the same blind spot; both now search `src/` when the repository has Python files in it, which took Q1 from 7.9% to 98.6% recall. Q5 and Q6 follow a name imported through a re-export (`from click import Option`, declared in `core.py`) to the declaring file, as the truth does. Q9 counts the uses a test makes of a class through a module alias (`click.Command`), an object created (`Command(...)`) and a re-export. Q8 needs the edge from `get_help_option` to the nested `show_help` it passes as `callback=`, which the truth counts and the adapter now records as a call with `detail.passed`.
- The Q4 truth lacked `File(ParamType)` and `Path(ParamType)` (`types.py` lines 642 and 764): scip-python wrote no implementation relationship for those two classes, though its index references `ParamType#` at the base-list position of each header. The truth now also reads a class referenced in a `class Name(...)` base list as a base (the same repair as PHP's). Its expected implementers went from 12 to 14, the facts digest did not change, and ProofMesh's answer was right all along (14 rows).
- Python's `precise` tier now meets every bar (Q1 97.7% / 98.6%, Q2 and Q3 100%, Q4 to Q6 100%, Q8 valid at 7 hops, Q9 95.8% / 100%) and is marked `supported`. Its `syntax` tier is marked `supported` too since #634 (below).
- Importing a scip-ruby index failed on parameter symbols (`run().(lint)`): the importer made one symbol for the method and one for each parameter at the same span and the second collided with the first (`UNIQUE constraint failed: symbol.id`). A parameter is now treated as a type parameter is (FR3244).

### PHP and C# (#9)

`sh bench/graph-bench/run-lang.sh php|csharp` runs the same pipeline (`go-truth.py prepare <cache> --lang php|csharp` is the online step).

| | PHP | C# |
|---|---|---|
| Corpus | slimphp/Slim 4.14.0, `5943393b` | jbogard/MediatR 12.4.1, `fb309026` (the library and its tests) |
| Truth | scip-php 0.0.1 | scip-dotnet 0.2.16 (Roslyn, MSBuild) |
| Image | `davidrjenni/scip-php@sha256:7149d...` (linux/amd64, run under emulation) | `mcr.microsoft.com/dotnet/sdk@sha256:8c6ed...` (linux/arm64; the tool is installed from NuGet by version) |
| Second tier | SCIP fidelity | Roslyn adapter (`precise`) |
| Facts SHA-256, two runs | `a159cfdd...` | `aff9cda7...` |

- Neither indexer gives a symbol kind or an enclosing range: a callable is a symbol ending `).`, and its body comes from `extents.php` (PHP's own tokenizer, run in the container) or from `extents.py csharp` (a brace matcher, run on the host because the SDK image has no Python).
- PHP's dependencies are installed once online from `php-composer.lock` (committed; it is the lockfile Slim's `composer install` produced), then the index runs offline. C#'s NuGet packages are fetched once online and the index runs offline with `NuGetAudit=false`.
- scip-php records no implementation relationship, so PHP's Q4 truth reads a type named after `implements` or `extends` in a class or interface header as one (`php_heritage` in `scip_truth.py`); a SCIP tier that reads the same index finds none of them (0%). scip-dotnet records namespaces, not files, so C#'s imports are a namespace named on a `using` line, resolved to the files declaring a type in it (`imports: csharp`); entry points are the files nothing imports.
- PHP's syntax tier finds all 7 callers of `CallableResolverInterface::resolve` (Q3; 0 before): each is `$this->callableResolver->resolve(...)` on a property typed as the interface, which the PHP rules now bind through the declared type (`php_declared_type`, FR3055). PHP's SCIP tier misses one of the 18 dependents of `RouteParserInterface.php` (Q6, 94.4%, under the 95% bar): `tests/bootstrap.php`, a file scip-php indexes no document for, whose `use` statements stay with the syntax tier as candidates onto class symbols, and a dependents walk does not follow those to a file.
- The type-users question asks for files other than the one declaring the type, as the truth counts them; before the run applied that, every language's Q9 had one extra row, the declaring file (PHP `RouteContext.php`, Go `command.go`). The Go and PHP results were re-run with it; the other languages' committed results predate it.
- A language with a semantic adapter never reads a SCIP index for its files, so C#'s second tier is the Roslyn adapter, and the syntax tier is that adapter switched off (`PROOFMESH_CS_ADAPTER` naming a file that is not there).
- The Roslyn tier reads the packages the compiler run restored (`NUGET_PACKAGES` of `second_env` is `{cache}/nuget`). It read `$HOME/.nuget/packages` before, so a machine without MediatR's test packages (SimpleInjector, Lamar) could not bind `container.GetInstance<IMediator>()` and Q3 answered 0 rows (#603).
- scip-dotnet names a type by its last namespace segment, so `MediatR.Tests.PipelineTests.InnerBehavior`, the same type of `...DependencyInjection.Tests` and a generic type of the same name are one symbol, declared in several places. The truth counts each declaration (`declarations: all` in the corpus's `truth` profile): Q4 expects the 24 implementers of `IPipelineBehavior`, where the first declaration of each symbol gave 17 (`facts.def_sites` in `scip_truth.py`). The seven declarations the first-declaration truth lacked are nested classes of the two `PipelineTests.cs` files, each written `: IPipelineBehavior<...>`.
- scip-dotnet reports every call of a generic method instance on the first overload of that name: `IPublisher.Publish(+1).` (the generic one) has no call site while `IPublisher.Publish().` has 16, and Roslyn binds `mediator.Publish(new Ping())` to `Publish<Ping>` (`A_base_list_names_a_reference_to_each_type_it_lists_and_a_call_of_a_generic_instance_binds_to_the_generic_overload` in `adapters/csharp/test`). Q3's target lists both overloads (`overloads` in the corpus), so its callers are those of the method, 15 of them, and a tier is asked for both (`ask.mjs`).

Precision / recall over all questions of a class:

| Class, precision / recall | PHP syntax | PHP SCIP fidelity | C# syntax | C# Roslyn |
|---|---|---|---|---|
| callers (Q1 to Q3) | 100.0% / 100.0% | 100.0% / 100.0% | 100.0% / 100.0% | 100.0% / 100.0% |
| implementers (Q4) | 100.0% / 100.0% | 100.0% / 100.0% | 100.0% / 100.0% | 100.0% / 100.0% |
| importers (Q5) | 100.0% / 100.0% | 100.0% / 100.0% | - / 0.0% | 100.0% / 100.0% |
| dependents (Q6) | 100.0% / 94.4% | 100.0% / 94.4% | - / 0.0% | 100.0% / 100.0% |
| callers to 3 hops (Q7) | 97.0% / 100.0% | 100.0% / 100.0% | 70.6% / 85.7% | 93.3% / 100.0% |
| call path (Q8) | valid (shortest 3) | valid (shortest 3) | no valid path (shortest 3) | valid (shortest 3) |
| type users (Q9) | - / 0.0% | 100.0% / 100.0% | 0.0% / 0.0% | 100.0% / 100.0% |
| entry points (Q12) | 30.1% / 100.0% | 88.1% / 100.0% | 9.7% / 100.0% | 85.7% / 100.0% |
| tests that reach (Qt) | 100.0% / 100.0% | 100.0% / 100.0% | 72.7% / 100.0% | 76.1% / 87.5% |

### Syntax tier symbols and cross-module edges (#9)

Each run now also scores the syntax tier's symbols and cross-module edges, the two figures the syntax bar needs. The truth is every callable the compiler declares in a tracked file; the syntax tier's side is its `function`, `method` and `constructor` symbols, matched by file and declaration line (C#: each declaration is matched to the callable symbol whose span holds it, since the compiler declares a method at its name and the tier's symbol begins at its attributes; `spans.mjs` finds it through `get_symbols_at`). A cross-module edge is a resolved or candidate call, reference, inheritance or implementation between files of different directories where the source file imports neither the target file nor a file of its directory (`syntax_structure` in `go_callers.py`; it reads the snapshot with `proofmesh export --format csv`).

| Language | Symbols found / expected | Symbol recall | Symbol precision | Edges across modules |
|---|---|---|---|---|
| go | 566 / 566 | 100.0% | 100.0% (566 of 566) | 0 |
| java | 923 / 924 | 99.9% | 100.0% (923 of 923) | 0 |
| python | 1205 / 1224 | 98.4% | 99.1% (1205 of 1216) | 0 |
| ruby | 1586 / 1596 | 99.4% | 98.9% (1586 of 1604) | 0 |
| c | 358 / 358 | 100.0% | 100.0% (358 of 358) | 0 |
| rust | 735 / 769 | 95.6% | 99.1% (735 of 742) | 0 |
| php | 705 / 705 | 100.0% | 99.7% (705 of 707) | 0 |
| csharp | 466 / 466 | 100.0% | 100.0% (466 of 466) | 0 (497 before the C# importers below) |

The bar is recall 95% and precision 98% with no edge across modules, import recall 95% (Q5) and the caller floors of Q1 to Q3. Go, Java, Python, C, Ruby, PHP and C# pass the symbol figures; Rust's recall is 95.6% (above the bar). After the module visibility of #597, every language but C# has no cross-module edge; C# had 497 because its imports were unresolved in the syntax tier, so no file imported what its new candidate calls and types reach, and its Q5 was 0 (fixed, see "C# importers and a PHP use in the index" below). Python's syntax tier fails Q1 to Q3 (no name matching, #634) and Rust's failed Q5 (87.5%, closed in "Rust: importers, dependents and implementers" below). So the `syntax` rows of Go, Java, C and PHP meet every bar and are `supported` in `docs/proofmesh/languages.md`; the others are `experimental`. Examples of the symbols each side lacks are in `symbols.missing` and `symbols.extra` (the first 20) of every committed result.

Each language's 30-row spot-check sample is `reviewed/<language>-sample.json` (`agree` records the owner's check). The owner spot-checked all eight samples on 30 Nov 2026: 238 of 240 rows agreed, and the 2 wrong ones were fixed in this PR. C Q7b listed `main` in `test.c` as a 3-hop caller of `parse_value`, because every test's `main` shares one scip-clang symbol (the corpus now sets `scope_redefined`, which scopes a symbol defined in several files to each). PHP Q12 listed `Slim/Routing/Route.php` as imported by nothing, because scip-php emits no occurrences for some test files, so a top-level `use` in any tracked PHP file now counts as an import. Both truths were regenerated (identical across two runs) and rescored; `results/c.json` and `results/php.json` are updated. The reviewed samples keep the rows the owner saw. `pnpm check:languages` reads `results/<language>.json`, the committed copy of a run's `summary.json`, against the bars in `docs/proofmesh/languages.md`; the `supported` rows are listed there.

### Importers, dependents and cross-module edges (#597)

Q5 and Q6 were empty for most syntax tiers because the answer was in the snapshot and the question could not reach it, not because the import edges were missing. The syntax tier binds an import only as a `candidate` or `ambiguous` row (FR215), and its candidates are symbols: a whole-file import (a C `#include`, a Go package) names the module symbols, but `import static p.Util.f`, `use a::Map` and `use Slim\Interfaces\X` name a member or a type. `get_relationships` on a file looked the candidates up by the file and its module symbol only, and `analyze_impact` over `imports` followed candidate edges for calls and supertypes alone. Both now read a candidate import by any symbol of the file, and a Go package import lists every file of its package instead of the first five (FR3060). A SCIP import of a Go package resolved to one file, the first alphabetically, because scip-go also defines the package in one of its files; it now links every file that declares in it (FR3061). A Rust `use` of a name the crate root re-exports (`pub use crate::map::IndexMap;`) leads to the file that declares it.

The cross-module figure counted any use across directories with no import of the target's directory. It now takes the module each language declares (FR3062, `visibility` in `corpus.json`): C `#include` and Ruby `require` load what the imported file loads, so a file reaches what its imports reach; Java, Rust, PHP and C# share names inside one build project, so the module is the project the build graph put the file in. Go and Python stay by directory. The truth is unchanged: the `facts_sha256` of each result is the one it had.

| Syntax tier, found / returned / expected | Q5 before | Q5 after | Q6 before | Q6 after | Cross-module edges before | after |
|---|---|---|---|---|---|---|
| go | 0 / 0 / 11 | 11 / 11 / 11 | 0 / 0 / 11 | 11 / 11 / 11 | 0 | 0 |
| java | 0 / 0 / 15 | 15 / 15 / 15 | 0 / 0 / 16 | 16 / 16 / 16 | 1269 | 0 |
| c | 0 / 0 / 3 | 3 / 3 / 3 | 0 / 0 / 22 | 22 / 22 / 22 | 486 | 0 |
| php | 0 / 0 / 9 | 9 / 9 / 9 | 0 / 0 / 18 | 17 / 17 / 18 | 22 | 0 |
| rust | 0 / 0 / 16 | 14 / 14 / 16 | 0 / 0 / 24 | 20 / 20 / 24 | 32 | 0 |
| ruby | n/a | n/a | n/a | n/a | 79 | 0 |
| csharp | 0 / 0 / 17 | 0 / 0 / 17 | 0 / 0 / 38 | 0 / 0 / 38 | 7 | 7 |

Go's SCIP tier went from 0 / 0 / 11 to 11 / 11 / 11 on Q5 and Q6. Left over: the C# syntax tier has no constrained import rules, so a `using` stays unresolved and Q5 is still 0 (its precise tier is 17 of 17); Rust's two missing Q5 files are `test-serde/src/lib.rs`, whose `use indexmap::...` names a crate it lists only as a dev-dependency, and `src/set/mutable.rs` (not investigated), and its SCIP tier finds 9 of 16 (7 files missing, unchanged by this work; not investigated). With these results Go's syntax tier meets every bar and is `supported`; the other tiers still miss bars outside this change (symbols, callers, type users).

### Java, Rust, Ruby and C: symbol and caller gaps closed (#617 to #620)

Precision / recall, before to after:

| Question | Java syntax | Rust syntax | Rust SCIP | Ruby syntax | Ruby SCIP | C syntax |
|---|---|---|---|---|---|---|
| symbols | 95.6% / 84.0% to 100% / 99.9% | 95.9% / 95.5% to 99.1% / 95.6% | | 70.8% / 98.1% to 98.9% / 99.4% | | 73.1% / 94.7% to 100% / 100% |
| Q2 instance-method callers | 100% / 10% to 90.9% / 100% | 0 rows to 100% / 75.0% | 100% / 25.0% to 100% / 100% | 0 rows to 100% / 87.5% | 100% / 100% | |
| Q3 base-method callers | 50% / 20% to 83.3% / 100% | 100% / 93.3% | 100% / 100% | 0 rows to 100% / 100% | 0 rows to 100% / 100% | |
| Q9 files using a type | 0 rows | 66.7% / 40% to 75% / 40% | 83.3% / 100% to 100% / 100% | 0 rows | 96% / 100% to 100% / 100% | 0 rows |
| Q8 call path | not valid | not found | valid | not found | none to valid (4 hops) | valid |

The Java SCIP tier was 100% on Q1 to Q6 and Q8 and 95% precision on Q9, and is 100% on all of them, so `java` `scip` is `supported` in `docs/proofmesh/languages.md`. No other row changes, because no other tier passes every bar: Rust's SCIP Q5 is 56.2% and its Q4 is unmeasured, Ruby's Q4 to Q6 are unmeasured, C's SCIP Q9 is 100% but its Q2 to Q4 are not applicable and its Q7 is 1.5%, and every syntax tier still fails Q5 and the cross-module count. Facts SHA-256 and truth are unchanged for all four languages. Cross-module edges rose for Java (1269 to 1620) and Ruby (79 to 147) because more calls now bind, and fell for Rust (32 to 11); they are not the target of this change.

What was wrong, language by language:

- Java: the tags query named no constructor, so 41 explicit ones were missing, and scip-java also declares the default constructor a class or enum without one has, at its name (52 more); both are symbols now, the default one with no body hash and no documentation. Annotation type elements (25) are methods. A call on a variable whose declaration writes its type (`NameAllocator x`, a parameter, a field, `this.field`) binds the methods of that type (`java_declared_type`); `var`, lambda and varargs variables, arrays and fields of a supertype still bind nothing. The SCIP importer matched a class definition to the narrowest declaration of its name, which is now the default constructor, so it never matches a type to a constructor.
- Rust: 9 of the 12 callers of `Bucket::refs` pass it as a value (`.map(Bucket::refs)`). A path in an argument list whose last name is lowercase is a call site (FR167 already treats a method value as the call), and a name a module has only through its own `use` is followed. The 3 callers left in the syntax tier take `Bucket` from a slice pattern or a call result.
- Ruby: an identifier that no variable in scope names is a call (`options[:x]`, all 41 sites of Q3), `attr_*` declare methods, `autoload :Base, 'rack/protection/base'` is a require, and `stream = Stream.new; stream.each` binds through `Stream = Sinatra::Helpers::Stream`. `run-lang.sh ruby` had failed before this change: `attr_reader :app, :options` puts two symbols on one line and the question harness found its target by line, so it picked `app`; `ask.mjs` now picks the symbol of the compiler's name. Ruby's SCIP tier also sat at the 256 MB adapter budget (254 MiB) and more call sites tip it over, so the Ruby corpus sets `PROOFMESH_ADAPTER_MEMORY_MB` to 512.
- C: with a macro between the return type and the name (`int CJSON_CDECL main(void)`) the grammar reads `main` as a type, so 19 `main`s were missing.

How symbols are scored now (`symbol_scope` in `go_callers.py`; `symbols.not_scored` in each result counts what is left out):

- The truth is every definition occurrence of a callable in the index, not the first of each symbol: a producer gives one symbol to `def magic` defined in many RSpec blocks, and to a trait method named in several `impl` blocks.
- A syntax symbol is matched to the first declaration inside its span, as the caller questions already are, since a method's span also holds the `@Override` before it (36 Java methods were one false and one missing symbol).
- Left out, only where the truth tool has no representation of the thing, by the same rule for every language and counted by kind in `symbols.not_scored` of each result. A left-out symbol is never one the truth also declares: it is dropped from the reported side only, so it can raise precision and never recall. Measured on the committed results:

  | Kind | What the truth tool does | C | Ruby | Rust | PHP | Java | Go, Python, C# |
  |---|---|---|---|---|---|---|---|
  | `declarations_without_body` | scip-clang gives the name of a C prototype one occurrence with role 0 (a reference), no definition and no forward-definition role (checked on all 111: `cJSON.h` `cJSON_Parse` and the rest); the definition is in the `.c` file and is scored | 111 | 2 | | | 1 | 0 |
  | `named_examples` | an RSpec `it "does x" do` is a block, not a method, so scip-ruby (Sorbet) declares none; Sorbet does declare a Minitest spec's `it`, and those are scored | | 557 | | | | 0 |
  | `macro_rules` | the callables of the truth are functions and methods, and a `macro_rules!` item is neither | | | 7 | | | 0 |
  | `not_compiled` | no occurrence of any symbol inside the span: the build never compiled it (a `#if` branch, a `#[cfg(feature)]` item) | 14 | 9 | 8 | 1 | | 0 |

  Go, Python and C# leave out nothing. With nothing left out, C's precision would be 74.1% and Ruby's 73.0%, so C's and Ruby's symbol scores depend on this list; Ruby's syntax tier failed Q5 then (closed in "Ruby: importers, dependents and implementers" below), and C's was `supported`, because its precision over what the compiler has a representation of is 100%. A reviewer who disagrees with a row removes its branch in `symbol_scope` and the score falls.
- Q9 scores observed rows other than the declaring file's, as the truth lists the files that use a type other than the one declaring it: a doc-comment link is an inferred row, not a use.

Still short: Rust's functions inside the `quickcheck! { }` macro (34, which rust-analyzer expands) keep Rust's symbol recall at 95.6%, 5 symbols above the bar; Ruby's `it { }` and `example do` blocks with no description (18 symbols) are unmatched.

## An edit that removes a symbol patches (#686)

A removal used to be refused (`patchSymbols`: 'the re-analysed files declare other symbols'), so deleting a function, and the revert of an appended probe, built the snapshot whole. Same Orbit copy at `5bd5dffa`, `src/core/hash.ts`, `index` with `PROOFMESH_LOG_LEVEL=debug`: append two exported functions, remove one, then remove the other. A is `main` before this change, B is this branch; the arms ran one after the other, A at 1-minute load 28 to 47 and B at 15 to 16 on 18 CPUs, so compare the log lines (`patching snapshot` or a whole build), not the ratio.

| step | A: main | B: this branch |
|---|---|---|
| append two functions | 43.2 s, patched (load 47) | 14.6 s, patched (load 16) |
| remove one | 82.5 s, whole build (load 41) | 11.9 s, patched (load 16) |
| remove the other | 29.4 s, whole build (load 28) | 13.5 s, patched (load 16) |

Each patched snapshot's normalised dump digest equals a clean index's of the same tree in `snapshot-patch.test.ts` (a removed function other files call, a removed class member, a removed exported type other files import).

### Python syntax tier (#634)

With Pyright off every Python call was unresolved, no class use was recorded, and 51 of the 1,237 symbols had no compiler declaration. Precision / recall, before to after, on pallets/click 8.1.7 (truth scip-python 0.6.8, now run with `pythonPlatform` `All`; the pinned facts digest is `8322a19f...`, agreed by two independent runs):

| Question | Before | After |
|---|---|---|
| symbols | 95.9% / 98.5% (1186 of 1237) | 99.1% / 98.4% (1205 of 1216) |
| Q1 callers of `echo` | 0 rows | 97.7% / 98.6% (211 of 216, 214 expected) |
| Q2 callers of `CliRunner.invoke` | 0 rows | 100% / 100% |
| Q3 callers of `ParamType.to_info_dict` | 0 rows | 100% / 88.9% |
| Q4 implementers of `ParamType` | 0 rows | 100% / 100% |
| Q7 callers to 3 hops | 0 rows | 100% / 88.5% |
| Q9 files using `ParamType` | 100% / 4.3% (1 of 23) | 100% / 100% (23 of 23) |
| Q8 call path | not found | not found (shortest 7) |
| cross-module edges | 0 | 0 |

The Pyright tier is unchanged on every question the bar reads (Q12 expects one entry point fewer: `_winconsole.py` is now analysed and `_compat.py` imports it).

- Root cause of the symbol precision. The 51 extra symbols were not wrong extents or kinds. 19 are in `_winconsole.py`: under Linux Pyright treats the `assert sys.platform == "win32"` at the top of the module as unreachable, so scip-python emits no definition for any function in it, though Python's `ast` lists each one. The other 32 are a name declared more than once in a scope, for which scip-python gives one definition, the first, and none for the rest: 21 are `@overload` stubs with the definition after them (`Context.lookup_default`, `invoke`, `get_default`, `BaseCommand.main`, `Group.command`, `group`, `decorators.command`, `group`, `get_current_context`), 11 are `if`/`else` and test-helper redefinitions. The two remedies: the truth takes `pythonPlatform` `All` (the 20 functions of the module become declared, 19 of them symbols the tier already had; no row of the truth was edited), and the syntax tier keeps one symbol for an overload set (the first stub's declaration, over the whole run, so a call in the implementation is the symbol's own and an edit to it changes the symbol's body hash). A redefinition in an `if` and its `else` stays two symbols, a real callable on each platform: 11 symbols, 0.9% of precision.
- A pytest fixture is not bound. With the `runner` fixture of click's `conftest.py` (`return CliRunner()`) typed, Q2 returned 190 callers, 175 more than the truth's 15, because scip-python cannot know that an untyped test parameter is that fixture. They are real callers by pytest's rules and a compiler does not see them, so the tier leaves them out and Q2 is 100% / 100%; the receiver is bound where a constructor call or an annotation says its class.
- The reviewed spot-check sample `reviewed/python-sample.json` is the one of the previous facts digest.


### C# importers and a PHP use in the index

C# has no file imports: a `using` names a namespace, and a type of the same or an enclosing namespace needs no `using` at all. The truth (`scip_truth.py`) says what an importer is for C#: a file whose top-level `using A.B;` names a namespace that a file declares (or one `A.B` starts with, because scip-dotnet names a namespace by its last segment), or that uses a type another file declares, same namespace or not. The syntax tier had no rule for either (FR6600, FR6601): a `using` is now bound to the files that declare what it names (`cs_using`), and a type a file names, through the file's namespaces, the ones enclosing them and its usings, is an import of the file that declares it (`cs_type_use`, one row per set of declaring files, sited at the first use; comments, strings, using directives and names after a `.` are not read). The project is the module (`visibility` `project`), so a call between two files of one build project was never across modules, and one between projects now has the import.

| MediatR 12.4.1, syntax tier | Before | After |
|---|---|---|
| Q5 importers of `INotificationPublisher.cs` | 0 of 17 | 17 of 17 (precision 100%) |
| Q6 dependents | 0 of 38 | 38 of 38 (precision 100%) |
| edges across modules | 497 | 0 |
| symbols, Q1 to Q4, Q7 to Q9, Qt | as committed | unchanged |

Every bar of the `syntax` row now passes (symbols 100% / 100%, Q5 recall 100%, Q1 to Q3 100% / 100%, no edge across modules), so `csharp` `syntax` is `supported`. The rule is a name match, not a compiler fact: a local or a member named like a type counts as a use (the rows say `inferred`), and a non-ASCII identifier is not read.

PHP's SCIP tier missed `tests/bootstrap.php` among the 18 dependents of `RouteParserInterface.php` (Q6 17 of 18). Two causes, both on the path to that one row. The scorer dropped answers outside the compiler's documents, and scip-php writes no document for `bootstrap.php`, though the truth lists it from its `use` lines (FR6603): the syntax tier's answer had it all along, and its Q6 was 17 of 18 for that reason alone. And in the SCIP tier the syntax tier's own PHP symbols are only those of files the index has no document for, so `use Slim\Routing\RouteCollector;` in `bootstrap.php` found no class to bind to, and the dependents walk (which follows a candidate import onto a class of another file) had nothing to follow (FR6602). The `use` now binds to the index's class, and the row names its candidate by the index's own id. The shared dependents walk is unchanged, so no other language's rows moved: Go, Java, C, Rust, Python and Ruby re-ran with identical facts digests and identical scores.

| Slim 4.14.0 | Before | After |
|---|---|---|
| Q6 dependents of `RouteParserInterface.php`, syntax | 17 of 18 | 18 of 18 |
| Q6, SCIP fidelity | 17 of 18 | 18 of 18 |
| every other question and edges across modules | as committed | unchanged |

Every bar of PHP's `scip` row passes, so it is `supported`. `RESOLUTION_VERSION` is 18.


### Rust: importers, dependents and implementers

rust-analyzer 1.100.0 writes no implementation relationship, so Q4 was `unmeasured` and the SCIP row `experimental`; the syntax tier missed 2 of the 16 importers of `src/map.rs`, and the SCIP tier 7 of 16 and 4 of 24 dependents (FR6800 to FR6805). Three roots.

- **Q4 truth from rustdoc.** `cargo rustdoc --lib -- --document-private-items -Z unstable-options --output-format json` on the pinned image (`RUSTC_BOOTSTRAP=1` lets the stable 1.100.0 toolchain emit the unstable JSON; offline, from the locked registry) lists every `impl` of every trait, private ones included, as the compiler resolved them. `go-truth.py` runs it in the same container as rust-analyzer, in each of the two runs that must agree, and writes each `impl Trait for Type` of the crate as an `is_implementation` relationship between rust-analyzer's own symbols (`map/core/IndexMapCore#`, `Entries#`). A path rustdoc names must match exactly one symbol the index defines, or the run fails. Q4 asks which types implement the private trait `Entries` (the trait of Q3's method): `IndexMapCore`, `IndexMap` and `IndexSet`, the three `impl Entries for` lines of the source. The facts digest changed from `fc66b10d...` to `fdd1d4ca...` for that reason alone (nine relationship rows; no site or symbol changed). No newer rust-analyzer was needed: the pinned one is the stable toolchain's own component, and rustdoc is the same toolchain's.
- **A `use` is every file it names.** The index tier took the most specific symbol of a statement, so `use crate::{IndexMap, IndexSet}` imported one file and `use crate::map::MutableKeys` never imported `map.rs`. A Rust statement now imports every file that defines a symbol it names, modules included (FR6803), as the truth reads it. The syntax tier adds the module each path segment walks through (`crate::map::Walk` is also a use of `map`), and a `use` list no longer cuts its names for the cap, so a dependents walk follows all of them (FR6800).
- **Cargo's test crates.** `test-serde` is a workspace member whose `[dev-dependencies]` hold `indexmap` and whose whole `src/lib.rs` is `#![cfg(test)]`, so its `use indexmap::IndexMap` was `dependency_missing`. A dev-dependency is now seen from a file of `tests/`, `examples/` or `benches/`, a file that opens with `#![cfg(test)]` and a `#[cfg(test)] mod` (FR6801). The SCIP tier reads `impl Trait for Type` as an implementation, the type being the first type symbol after `for` (FR6802), as it does for PHP.

| indexmap 2.2.6 | Syntax before | Syntax after | SCIP before | SCIP after |
|---|---|---|---|---|
| Q4 implementers | not measured | 1 of 3 (not a bar) | not measured | 3 of 3 |
| Q5 importers of `src/map.rs` | 14 of 16 | 16 of 16 | 9 of 16 | 16 of 16 |
| Q6 dependents | 20 of 24 | 22 of 24 | 20 of 24 | 24 of 24 |
| Q1, Q2, Q3, Q8, Q9, symbols, edges across modules | as committed | unchanged | as committed | unchanged |

Every bar of both rust rows now passes (syntax: symbols 95.6% / 99.1%, Q5 100%, Q1 to Q3 100% / 100%, 75% / 100% and 93% / 100%, no edge across modules; SCIP: Q1 to Q6 and Q9 100% / 100%, a valid shortest path), so `rust` `syntax` and `scip` are `supported`. `RESOLUTION_VERSION` is 19 and the SCIP adapter 0.4.0. Left short and not a bar: the syntax tier's Q4 (`IndexMap` and `IndexSet` are each declared twice under `cfg(feature = "std")`, so the impl is attributed to the module), Q6 (`tests/tests.rs` and `tests/equivalent_trait.rs`), Q7 and Q9.

### Ruby: importers, dependents and implementers

scip-ruby 0.5.1 records no occurrence for a required file and no implementation relationship, so Q4, Q5, Q6 and Q12 were `unmeasured` and both Ruby rows `experimental`. Q4 to Q6 now have a truth, from sources that read the repository and run none of it, and the gaps it showed in ProofMesh are closed (FR7000 to FR7006).

**Where the truth comes from.** Sorbet itself was tried first and does not resolve `require` at all: `--print=file-table-json` lists the files it was given and `--print=symbol-table-json` the constants, with no edge from a `require` to a file (Sorbet resolves constants, not the load path). So the two kinds of truth have two sources, both in the image the other Ruby facts come from (`sourcegraph/scip-ruby@sha256:d5563adef7c2...`: scip-ruby 0.5.1, which is Sorbet, and Ruby 3.4.11 with Prism), offline, in each of the two runs that must agree:

- **Importers and dependents (Q5, Q6, Q12): `imports.rb`.** Ruby's own parser (Prism) reads every `.rb` file and finds each `require`, `require_relative` and `autoload` call with no receiver whose path argument is a plain string; a path built at run time (`File.join(...)`, interpolation) is not evaluated, because that needs the program running. Ruby's own `$LOAD_PATH.resolve_feature_path` (a core method that searches the load path for a feature and loads nothing) finds the file, with `--disable-gems`; `require_relative` is the path from the requiring file. The load path is the one Bundler gives a monorepo (`gemspec` in the Gemfile): the `lib` directory of every gemspec in the tree (a gemspec's default `require_paths`; none of the three sets its own), in path order, plus the `spec/` directory for a file under it (RSpec's default `-I spec`, which is what makes `require "spec_helper"` resolve). The standard library and gems outside the repository resolve to files outside it and are dropped. 146 edges, the same in two runs. Nothing the repository holds is executed: no gemspec, Gemfile, Rakefile or test is loaded.
- **Implementers (Q4): Sorbet's symbol table.** `scip-ruby --print=symbol-table-json` in the indexing run itself gives each class's superclass and mixins as Sorbet resolved them through the lexical nesting (`class Foo < Base` inside `module Rack::Protection` is `Rack::Protection::Base`), and `go-truth.py` writes each as an `is_implementation` relationship between scip-ruby's own symbols (`Rack#Protection#Base#`), the way the Rust truth reads rustdoc. A Sorbet name must match exactly one symbol the index defines, or the run fails rather than guess. A class implements its superclass and the modules it `include`s or `prepend`s; `extend` mixes into the singleton class and is no type of the class. Sorbet lists a class's mixins with the modules those include (`ContentFor` includes `Capture`, which includes `EngineTracking`, and lists both), so only the mixins no other mixin of the class brings in are direct; a module included both ways is counted once. A `describe "x" do` block is a class Sorbet makes (`<describe 'x'>`, in backticks in scip-ruby's symbols): it is a scope a class can be declared in and never an implementer. A type the index does not define (Object, Rack, a stdlib module) is no target.
- **A class opened again.** A Ruby class is reopened in several files (`Sinatra::Application` in `base.rb` and `main.rb`). An implementers row at any reopening is scored as the class's first declaration (`reopened` in the corpus's `truth`), so one class is one implementer however many files open it. A row that names another class is still wrong.

Questions: Q4 implementers of `Rack::Protection::Base` (15 subclasses), Q5 and Q6 importers and dependents of `lib/sinatra/base.rb` (21 and 86), Q12 entry points (not a bar), and, outside the bar, Q4b implementers of the module `Sinatra::Capture` (2, by `include`) and Q4c of `Sinatra::Base` (10, among them classes written in a `describe` block). The facts digest changed from `d5ab3b0f...` to `07a65dd6...` for that reason alone: relationship rows and `import` rows were added; no site or symbol changed. The scorer's `reopened` and `ruby` import profile are covered by `ruby-imports.test.ts`.

**What was wrong in ProofMesh.**

- **A required file in a SCIP index.** The SCIP adapter resolved a statement through the one symbol inside it, which for `require "x"` is the method `Kernel#require()`: every Ruby `require` was a `resolved_external` import of Kernel and no file was imported (Q5 and Q6 were 0 of 21 and 0 of 86). A Ruby statement now stays unresolved for the constrained pass, which binds it against the files the index has a document for, as it does in the syntax tier (FR7001). `RESOLUTION_VERSION` is 20.
- **No heritage in a SCIP index.** The index has no relationship, so Q4 was 0 of 15. The superclass or `include`/`prepend` the syntax tier read is bound through the index's occurrence of the constant inside it, from the class the index defines in that span (a class opened again names the symbol it opened); the SCIP adapter is 0.5.0 (FR7002).
- **`spec_helper`.** A spec requires `spec_helper`, which RSpec finds in `spec/`; `require` looked under `lib/` and the root only, so 14 files of `sinatra-contrib/spec` were not dependents of `lib/sinatra/base.rb` (Q6 72 of 86), and a class in a spec reached nothing (`class ::Parent < Sinatra::Base`, Q4c). A file under `spec/` also sees that directory (FR7000). `prepend` was not recorded; it is now an `inherits` row with `detail.relation` `prepend`, the syntax adapter 0.6.1 (FR7006). `extend` stays unrecorded, as the truth has it.

| sinatra 4.1.1 | Syntax before | Syntax after | SCIP before | SCIP after |
|---|---|---|---|---|
| Q4 implementers of `Rack::Protection::Base` | not measured (15 of 15 on the new truth) | 15 of 15 | not measured (0 of 15 on the new truth) | 15 of 15 |
| Q5 importers of `lib/sinatra/base.rb` | not measured (21 of 21) | 21 of 21 | not measured (0 of 21) | 21 of 21 |
| Q6 dependents | not measured (72 of 86) | 86 of 86 | not measured (0 of 86) | 86 of 86 |
| Q4b, Q4c (not bars) | 1 of 2, 3 of 10 | 2 of 2, 10 of 10 | 0 of 2, 0 of 10 | 2 of 2, 10 of 10 |
| Q12 entry points (not a bar) | not measured | 88 of 88, precision 84.6% | not measured | 88 of 88, precision 84.6% |
| Q1 to Q3, Q7, Q8, Q9, symbols, edges across modules | as committed | unchanged | as committed | unchanged |

All 146 import edges of the truth are the edges ProofMesh gives, in both tiers, and every bar of both ruby rows now passes (syntax: symbols 99.4% recall and 98.9% precision, Q5 100%, Q1 to Q3 at 100% / 100%, 100% / 87.5% and 100% / 100%, no edge across modules; SCIP: Q1 to Q6 and Q9 100% / 100%, a valid shortest path at 4 hops), so `ruby` `syntax` and `scip` are `supported`. Left short and not a bar: the syntax tier's Q7 (53.8% recall) and Q9 (no type uses), and Q12's precision: the truth lists files that declare something, and ProofMesh also lists 16 scripts that declare nothing (`examples/simple.rb`, some specs) as entry points. The symbol score still leaves out the 557 named RSpec examples, as before (see "Symbol scope"); the Ruby syntax row's symbol precision depends on that list (73.0% without it).
