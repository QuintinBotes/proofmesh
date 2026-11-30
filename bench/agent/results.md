# Agent gain (#35)

Run 4, 30 Nov 2026, with the ProofMesh arm on the slim `agent` tool profile (`proofmesh mcp --tools agent`). Runs 1 to 3 are discarded. **SC-1 not met** (pass rate 100%, at least built-in 99%, but median tokens 1.02x built-in, bar 0.5x). **SC-2 met** (pass rate 100%, at least Serena's 100%; median tokens 0.81x Serena's, lower).

Money: about $55 of the $150 hard cap in total ($39.2 before this run, this run $14.0, two smokes about $1.5; the harness's own "spent" line, $53.24, omits the smokes).

## What changed since run 3
- New tool profile `agent` (`--tools agent`): find_symbols, get_relationships, analyze_impact, find_tests and search_sources only, each with a one-line description and only the fields a coding agent needs (2,061 bytes of tools/list against up to 20,000 for core), plus a short server instruction. Calls still validate against the full schema; a tool outside the profile is refused by name. The core, data, claims, extra, all and evidence profiles are unchanged.
- bench/agent/run.mjs starts the ProofMesh arm with `--tools agent`. Tasks, truth, prompts and the other arms are unchanged.
- Smoke before the run (ProofMesh only): the agent called get_relationships, analyze_impact and search_sources, and 7 of 7 callers_2hop runs passed with 3 to 5 turns.
- Result against run 3: ProofMesh median tokens 143,956 to 114,653 (-20%); cached tokens per turn (median, cache read + write over turns) are 25,287 for ProofMesh, 31,060 built-in and 36,817 Serena. ProofMesh is now level with built-in (1.02x), not at half of it: built-in answers these tasks in a median 3 tool calls and 4 turns, the same as ProofMesh, so the 0.5x bar is out of reach on this task set with the schema cost already near zero.

Fixture: typeorm @ 3d55188c0dd1256f520143379ecf97f45e71acba (src/, test/). Truth: TypeScript checker 6.0.3. 30 tasks, 3 runs per task and arm (90 per arm), model `sonnet` (served as claude-sonnet-5-5), `claude -p` 2.1.332 (Claude Code).
Spent $53.24 of the $150 hard cap. All planned runs finished.

| arm | runs | pass rate (95% Wilson CI) | median tokens | p90 tokens | median input / output / cache read / cache write | median tool calls | median wall | cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| builtin | 90/90 | 89/90 = 99% (94% to 100%) | 112,108 | 196,372 | 6 / 1,465 / 107,395 / 4,988 | 3 | 12 s | $4.55 ($0.051/run) |
| serena | 90/90 | 90/90 = 100% (96% to 100%) | 140,717 | 252,637 | 6 / 1,202 / 135,937 / 5,078 | 3 | 12 s | $4.74 ($0.053/run) |
| proofmesh | 90/90 | 90/90 = 100% (96% to 100%) | 114,653 | 207,147 | 6 / 1,395 / 110,332 / 5,494 | 3 | 12 s | $4.74 ($0.053/run) |

Tokens per run are input + output + cache read + cache write. A run passes when its final JSON array has recall and precision of at least 0.9 against the checker truth (edit tasks: see the end).

## Comparison
- vs builtin: pass rate 100% against 99% (at least equal); median tokens 114,653 against 112,108, ratio 1.02x (bar 0.5x: NOT met).
- vs serena: pass rate 100% against 100% (at least equal); median tokens 114,653 against 140,717, ratio 0.81x (lower: yes).

Runs with an error (counted as run, failed unless the answer still checked): 0.

## Per kind (pass / runs)
| kind | builtin | serena | proofmesh |
| --- | --- | --- | --- |
| completeness | 15/15 | 15/15 | 15/15 |
| callers_2hop | 21/21 | 21/21 | 21/21 |
| dependents | 20/21 | 21/21 | 21/21 |
| test_selection | 15/15 | 15/15 | 15/15 |
| implementations | 9/9 | 9/9 | 9/9 |
| type_users | 9/9 | 9/9 | 9/9 |

## Tool usage per arm (runs that called any MCP tool / runs; MCP calls / all calls; by tool)
- builtin: 0/90 runs; 0/393 calls; Grep 173, Read 97, Edit 97, Bash 25, Write 1
- serena: 19/90 runs; 93/355 calls; Grep 188, Read 47, serena__replace_content 19, serena__initial_instructions 18, Bash 16, serena__find_referencing_symbols 15, serena__replace_in_files 15, serena__find_symbol 12, Edit 11, serena__get_diagnostics_for_file 7, serena__replace_symbol_body 6, serena__get_symbols_overview 1
- proofmesh: 88/90 runs; 124/421 calls; Grep 135, Edit 91, proofmesh__get_relationships 75, Read 58, proofmesh__analyze_impact 26, proofmesh__search_sources 23, Bash 13

Edit tasks (completeness) pass when the function declares the new parameter and the compiler reports no more errors, by file and code, than on the untouched fixture.
