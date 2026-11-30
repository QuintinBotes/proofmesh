# Agent gain (#35): run 1, 30 Nov 2026, NOT a valid comparison

Claude Code deferred the MCP tools behind ToolSearch, so the agent almost never loaded them: ProofMesh tools were used in 3 of 90 runs and Serena tools in 0 of 90. The three arms were effectively the built-in arm three times, which is why the numbers are within noise. The tasks were also easy for Grep: median 1 tool call, 99 to 100% pass in every arm, and about 38k tokens of each run are the cached Claude Code system prompt.

`run.mjs` now sets `ENABLE_TOOL_SEARCH=false`, so every arm sees its MCP tools up front (2-task smoke: ProofMesh tools used in both ProofMesh runs). The full rerun with that fix has not been done (about $0.11 per run in the smoke, roughly $30 for 270). SC-1 and SC-2 are not evaluated.

Fixture: typeorm @ 3d55188c0dd1256f520143379ecf97f45e71acba (src/). Truth: TypeScript checker 6.0.3. 30 tasks (callers, importers, implementations, type users; file-set answers), 3 runs per task and arm, model `sonnet` (served as claude-sonnet-5-5), `claude -p` 2.1.332. Spent $5.44 of the $150 hard cap.

| arm | runs | pass rate (95% Wilson CI) | median tokens | p90 tokens | median input / output / cache read / cache write | median tool calls | median wall | cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| builtin | 90/90 | 89/90 = 99% (94% to 100%) | 39,653 | 60,003 | 4 / 544 / 38,402 / 879 | 1 | 6 s | $1.74 |
| serena | 90/90 | 90/90 = 100% (96% to 100%) | 40,592 | 61,350 | 4 / 576 / 39,250 / 1,005 | 1 | 6 s | $1.80 |
| proofmesh | 90/90 | 90/90 = 100% (96% to 100%) | 42,173 | 64,904 | 4 / 544 / 40,924 / 1,009 | 1 | 6 s | $1.89 |

Tokens per run are input + output + cache read + cache write. A run passes when its final JSON array has recall and precision of at least 0.9 against the checker truth. Only two of the issue's four task kinds (impact questions, localisation-like file sets) are covered; completeness and test-selection tasks are not built.
