# Agent gain (#35)

Run 2, 30 Nov 2026 (the only valid run). Run 1 earlier the same day ($5.44, 270 runs on a src-only fixture) is discarded: Claude Code deferred MCP tools behind ToolSearch and they went unused. `run.mjs` now sets `ENABLE_TOOL_SEARCH=false`. Spend counted toward the cap: $20.97 including a prior of $6.50 for run 1 and smokes; this run alone $14.47.

**Success criteria: SC-1 not met** (ProofMesh pass rate 83%, at least built-in 82%, but median tokens 1.22x built-in, bar 0.5x). **SC-2 not met** (pass rate equal to Serena, tokens 1.03x, not lower). Measured here, an agent with ProofMesh tools did not save tokens or gain tasks: each run carries about 100k cached tokens of Claude Code prompt and the tools add schemas, while Grep alone finds these answers in about 3 calls. Pass rates are identical across arms in callers_2hop (9/21) and test_selection (12/15), which points at the same tasks failing for every arm (truth that no arm reproduced), not at tool differences; not investigated. Task kinds: completeness (edit, compiler check), callers two levels up, importers two levels up, test selection (test files importing a module directly), implementers, type users. Localisation from issue text is not covered.

Fixture: typeorm @ 3d55188c0dd1256f520143379ecf97f45e71acba (src/, test/). Truth: TypeScript checker 6.0.3. 30 tasks, 3 runs per task and arm (90 per arm), model `sonnet` (served as claude-sonnet-5-5), `claude -p` 2.1.332 (Claude Code).
Spent $20.97 of the $150 hard cap. All planned runs finished.

| arm | runs | pass rate (95% Wilson CI) | median tokens | p90 tokens | median input / output / cache read / cache write | median tool calls | median wall | cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| builtin | 90/90 | 74/90 = 82% (73% to 89%) | 119,525 | 202,710 | 6 / 1,624 / 107,402 / 5,073 | 3 | 14 s | $4.67 ($0.052/run) |
| serena | 90/90 | 75/90 = 83% (74% to 90%) | 140,825 | 242,131 | 6 / 1,229 / 135,818 / 4,873 | 3 | 12 s | $4.60 ($0.051/run) |
| proofmesh | 90/90 | 75/90 = 83% (74% to 90%) | 145,486 | 251,399 | 6 / 1,505 / 138,607 / 5,822 | 4 | 13 s | $5.21 ($0.058/run) |

Tokens per run are input + output + cache read + cache write. A run passes when its final JSON array has recall and precision of at least 0.9 against the checker truth (edit tasks: see the end).

## Comparison
- vs builtin: pass rate 83% against 82% (at least equal); median tokens 145,486 against 119,525, ratio 1.22x (bar 0.5x: NOT met).
- vs serena: pass rate 83% against 83% (at least equal); median tokens 145,486 against 140,825, ratio 1.03x (lower: NO).

Runs with an error (counted as run, failed unless the answer still checked): 0.

## Per kind (pass / runs)
| kind | builtin | serena | proofmesh |
| --- | --- | --- | --- |
| completeness | 15/15 | 15/15 | 15/15 |
| callers_2hop | 9/21 | 9/21 | 9/21 |
| dependents | 20/21 | 21/21 | 21/21 |
| test_selection | 12/15 | 12/15 | 12/15 |
| implementations | 9/9 | 9/9 | 9/9 |
| type_users | 9/9 | 9/9 | 9/9 |

## Tool usage per arm (runs that called any MCP tool / runs; MCP calls / all calls; by tool)
- builtin: 0/90 runs; 0/412 calls; Grep 187, Read 97, Edit 96, Bash 27, Glob 5
- serena: 15/90 runs; 74/329 calls; Grep 181, Read 48, serena__replace_content 26, Bash 17, serena__replace_in_files 16, serena__initial_instructions 13, serena__find_symbol 9, serena__get_diagnostics_for_file 7, Edit 5, Glob 4, serena__replace_symbol_body 2, serena__find_referencing_symbols 1
- proofmesh: 63/90 runs; 140/442 calls; Grep 136, Edit 87, proofmesh__get_relationships 71, Read 57, proofmesh__analyze_impact 30, proofmesh__find_symbols 21, Bash 20, proofmesh__search_sources 17, Glob 2, proofmesh__list_repositories 1

Edit tasks (completeness) pass when the function declares the new parameter and the compiler reports no more errors, by file and code, than on the untouched fixture.
