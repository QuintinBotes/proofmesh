# Agent gain (#35)

Run 3, 30 Nov 2026, after the truth fixes and product changes below (branch feat/agent-gain-2). Runs 1 and 2 are discarded. **SC-1 not met** (ProofMesh pass rate 100%, at least built-in 99%, but median tokens 1.25x built-in, bar 0.5x). **SC-2 not met** (pass rate at least Serena's 99%, tokens 1.02x, not lower).

Money: $39.2 of the $150 hard cap in total ($22.6 before this run: earlier runs $20.97, smokes $1.63; this run $16.5). A duplicate benchmark process was started by mistake and killed after about 34 runs; its rows are in `out/run3/runs.jsonl` and its cost is counted, but the table below is one process's 270 runs (the harness's own "spent" line, $37.02, omits the duplicate).

## What changed since run 2
Truth (every arm failed the same tasks in run 2: callers_2hop 9/21, test_selection 12/15; all of it was truth or prompt, not tool differences):
- callers_2hop filepathToName, hash, toPortablePath, snakeCase: the checker's dispatch rule adds the interface or abstract base member (`Driver.buildTableName`, `NamingStrategyInterface.tableName`) to the transitive callers as an answer item. Such a member holds no call, so its file is not "a file containing a function that calls it". `gen-tasks.mjs` now keeps only files that hold a call. The truth files lost: `src/driver/Driver.ts`, `src/driver/sqlite-abstract/AbstractSqliteDriver.ts`, `src/naming-strategy/NamingStrategyInterface.ts`. No other task changed.
- test_selection PlatformTools: truth lists `test/github-issues/3302/subscriber/PostSubscriber.ts`, a helper, but the prompt asked for "test files". The prompt now asks for files under `test/`, helpers included. Truth unchanged.
- No truth was tuned toward an arm: both fixes follow the wording of the prompt.

Product (general, not benchmark-specific):
- Server instructions no longer say "Start with find_symbols". They send an agent that knows the symbol and file straight to `get_relationships` or `analyze_impact` with `{ name, path }` (or `path` for a file), name the `imports`, `references`, `implements`/`inherits` types, and say that a lean answer lists every resolved match.
- `analyze_impact` on a file subject follows `imports` by default (before, it answered 0 rows plus a hint).
- `analyze_impact` failed with INTERNAL_ERROR ("Cannot read properties of undefined (reading 'start_line')") on a file whose importers include one reached through an edge recorded in another file; fixed.
- tools/list is unchanged in size (core, under 20,000 bytes).

## Why ProofMesh cost more tokens (run 2 transcripts)
- Extra turns: each turn re-reads the cached Claude Code prompt, about 33k tokens for built-in, 34k to 46k with ProofMesh's tool schemas. ProofMesh took 1 extra turn on dependents, implementations and type_users (find_symbols first, as instructed), and 5 `get_relationships` calls where one `analyze_impact` fit.
- Re-verification: after a ProofMesh answer, the agent ran Grep on the same question in most runs (run 3: 57 of 75 read-task runs still do; the unresolved-call-sites note invites it).
- File impact answered 0 rows by default, so agents fell back to Grep.
- Smoke (2 to 4 runs per kind, ProofMesh only): implementations 150k to 93k tokens (3 turns to 2), callers_2hop analyze_impact in one call.
- What remains: the tool schemas (about 20 KB, roughly 13k cached tokens per turn) cost more than the one or two Grep calls they replace on tasks Grep answers in one or two calls. Closing the rest needs a smaller default tool set, a spec change to FR420, not done here.

Fixture: typeorm @ 3d55188c0dd1256f520143379ecf97f45e71acba (src/, test/). Truth: TypeScript checker 6.0.3. 30 tasks, 3 runs per task and arm (90 per arm), model `sonnet` (served as claude-sonnet-5-5), `claude -p` 2.1.332 (Claude Code).
All planned runs finished.

| arm | runs | pass rate (95% Wilson CI) | median tokens | p90 tokens | median input / output / cache read / cache write | median tool calls | median wall | cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| builtin | 90/90 | 89/90 = 99% (94% to 100%) | 115,464 | 201,094 | 6 / 1,415 / 107,134 / 5,086 | 3 | 11 s | $4.74 ($0.053/run) |
| serena | 90/90 | 89/90 = 99% (94% to 100%) | 140,913 | 248,406 | 6 / 1,255 / 135,921 / 4,701 | 3 | 12 s | $4.66 ($0.052/run) |
| proofmesh | 90/90 | 90/90 = 100% (96% to 100%) | 143,956 | 297,193 | 6 / 1,313 / 138,665 / 5,539 | 2 | 12 s | $5.02 ($0.056/run) |

Tokens per run are input + output + cache read + cache write. A run passes when its final JSON array has recall and precision of at least 0.9 against the checker truth (edit tasks: see the end).

## Comparison
- vs builtin: pass rate 100% against 99% (at least equal); median tokens 143,956 against 115,464, ratio 1.25x (bar 0.5x: NOT met).
- vs serena: pass rate 100% against 99% (at least equal); median tokens 143,956 against 140,913, ratio 1.02x (lower: NO).

Runs with an error (counted as run, failed unless the answer still checked): 0.

## Per kind (pass / runs)
| kind | builtin | serena | proofmesh |
| --- | --- | --- | --- |
| completeness | 15/15 | 15/15 | 15/15 |
| callers_2hop | 20/21 | 20/21 | 21/21 |
| dependents | 21/21 | 21/21 | 21/21 |
| test_selection | 15/15 | 15/15 | 15/15 |
| implementations | 9/9 | 9/9 | 9/9 |
| type_users | 9/9 | 9/9 | 9/9 |

## Tool usage per arm (runs that called any MCP tool / runs; MCP calls / all calls; by tool)
- builtin: 0/90 runs; 0/390 calls; Grep 182, Edit 95, Read 93, Bash 20
- serena: 15/90 runs; 79/318 calls; Grep 179, Read 41, serena__replace_content 31, Bash 18, serena__replace_in_files 16, serena__initial_instructions 14, serena__get_diagnostics_for_file 9, serena__find_symbol 8, Write 1, serena__replace_symbol_body 1
- proofmesh: 90/90 runs; 96/377 calls; Grep 102, Edit 93, Read 66, proofmesh__get_relationships 54, proofmesh__analyze_impact 42, Bash 20

Edit tasks (completeness) pass when the function declares the new parameter and the compiler reports no more errors, by file and code, than on the untouched fixture.
