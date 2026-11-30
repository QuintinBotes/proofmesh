# Parity benchmark: ProofMesh and every local alternative

The thirteen question classes of `bench/graph-bench` (callers, implementations, importers, dependents, transitive
callers, call paths, type users, dead code, cycles, entry points, hubs), asked of ProofMesh and of each local tool an agent
could use instead, on one pinned public fixture, and scored on one truth: the TypeScript compiler's own checker
(`bench/graph-bench/truth.mjs`), not any tool. Every tool runs offline and none calls a model.

## Run it

From the root of this clone:

```sh
pnpm install --frozen-lockfile && pnpm build
sh bench/parity/install.sh      # once: the pinned comparators, in user space (network)
sh bench/parity/run.sh          # then read bench/parity/out/parity.md
```

- The fixture is TypeORM at commit `3d55188c0dd1256f520143379ecf97f45e71acba` (0.3.20, MIT). `run.sh` fetches that
  commit once and copies only `src/` and `LICENSE` into a new git repository at `$TMPDIR/parity-typeorm`
  (`PARITY_FIXTURE` moves it), with a `PROVENANCE` note and this `tsconfig.json`, and no `node_modules`, so every tool
  reads the same 504 files. None of its code is ever committed here.

  ```json
  { "compilerOptions": { "target": "es2020", "module": "commonjs", "moduleResolution": "node", "lib": ["es2020"],
      "experimentalDecorators": true, "emitDecoratorMetadata": true, "strict": false, "skipLibCheck": true, "noEmit": true },
    "include": ["src"] }
  ```

- Each run works on its own copy of the fixture, in a new directory under `$TMPDIR` that it names on stderr
  (`parity: fixture copy <dir>`) and removes when it ends; the ProofMesh data, the SCIP index, Serena's home (linked to
  the shared home's language servers) and the results are kept there too. The fixture at `PARITY_FIXTURE` is only
  read, so two runs at once, on one fixture and one `out/`, never edit, index or clean up each other's files: each
  exits 0 with its own table. Each file of `out/` is put in whole, by rename, from the run that wrote it last; when
  two runs end at the same moment, `parity.md`, `results.json`, `truth.json` and `raw/` can come from different runs.
  The first run builds the fixture in a directory of its own and renames it into place, so runs that start together
  with no fixture use one whole copy. A `PARITY_FIXTURE` that exists without a `PROVENANCE` note is refused, not
  replaced.
- Needs Node 22.13+, git, `sqlite3` and `/usr/bin/time`. Comparators are looked up on `PATH`, after
  `$PARITY_TOOLS/bin` and `$PARITY_TOOLS/npm/node_modules/.bin` (default `~/.local/share/proofmesh-parity`, where
  `install.sh` puts them). A comparator that is missing, at another version or failing reads `not run: <reason>` in
  its column; the other columns are still filled and the command exits 0.
- Results go to `out/` (ignored by git; `PARITY_OUT` moves it): `parity.md` (the tables), `results.json` (per tool
  and question: misses, extras, ms, bytes, every build time), `raw/` (each tool's answers) and `truth.json`.
- Times are medians of three runs (`PARITY_RUNS`). A full run takes about half an hour, most of it Graphify and
  scip-typescript builds.

| File | What it does |
|---|---|
| `run.sh` | Builds the fixture once, then runs `run.mjs` |
| `run.mjs` | Copies the fixture, times each tool's builds, asks each question, scores every answer and writes `out/` |
| `questions.json` | The twelve questions and their targets in the fixture |
| `aider-map.py` | aider's `RepoMap.get_repo_map`, run by aider's own Python, offline and with the same maps each run |
| `install.sh` | Installs the pinned comparators in user space |
| `description.mjs`, `description-items.mjs`, `description-leak.mjs` | The description-to-code class (#248): runner, 71 items with truth sets, leak check; `run.sh --class description-to-code` |
| `rename.mjs` | After `run.sh` built the fixture: scores `plan_rename`'s code sites for ten pinned symbols against the TypeScript language service's `findRenameLocations`, at `file:line` (#38); exits 1 on any miss or extra |
| `xrepo.sh`, `xrepo.mjs` | Cross-repository calls on a public library and application pair (#28 scenario 4), below |
| `../graph-bench/lib.mjs` | Truth per question, scoring, and the Graphify and ProofMesh adapters, shared with `bench/graph-bench` |

## Cross-repository calls: a library and an application (#28, SC-002)

```sh
sh bench/parity/xrepo.sh        # prints one row per library callee and the share resolved; exits 1 under 95%
```

- The pair is [Excalibur](https://github.com/excaliburjs/Excalibur) at tag v0.32.0 (`7cb426da0dae70eb50a42341a35e7bbd74395579`,
  BSD-2-Clause) and its sample game [sample-tactics](https://github.com/excaliburjs/sample-tactics) at
  `bfe18ba107897ab5c662fdb909fb0b10669daf1a` (BSD-2-Clause), which depends on `excalibur` ^0.32.0. The first run fetches both commits
  and the published package `excalibur@0.32.0` (`npm pack`) once into `$TMPDIR/parity-xrepo` (`PARITY_XREPO` moves it): `lib/` and
  `app/` hold each repository's `src/`, licence, `package.json` and `tsconfig.json` (the library without `src/spec` and
  `src/stories`), `installed/excalibur` the package as `npm install` leaves it, and a `PROVENANCE` note. None of it is ever committed
  here. A `PARITY_XREPO` with no `PROVENANCE` is refused.
- Every run after that is offline. It copies the fixture into a new directory under `$TMPDIR` (named on stderr, removed at exit),
  makes `lib/` and `app/` git repositories, and puts the package at `app/node_modules/excalibur`.
- **Truth:** `bench/graph-bench/truth.mjs` over the application's sources with its own compiler options and `excalibur` mapped to
  the library's `src/engine/index.ts`: every call or `new` in the application whose callee the checker declares in the library.
- **ProofMesh:** both repositories registered and indexed, in one workspace, linked; then, over MCP in the core profile, for each
  callee the truth names, `get_relationships` inbound `calls` with `include_workspace` from the library's side. A truth site counts
  when a resolved row of the application names its `file:line`. A resolved row the truth does not hold is counted as extra.

Run on 2026-11-27 with this change, ProofMesh 0.1.0, TypeScript 6.0.3, on an Apple M5 Max (macOS, Node 26.13.1): the link file holds
400 resolved `calls` and 7 resolved `inherits` from sample-tactics into Excalibur, and

> 400 of 400 application call sites into excalibur resolved to the library's symbol (100.0%); 0 resolved rows the checker does not count.

over 81 library callees (from `vec`, 51 sites, and `delay`, 25, to constructors such as `Actor` and `ImageSource` and members such
as `GraphicsComponent.use` and `Vector.scale`). Two runs in a row gave the same table.

## The comparators

They are benchmark-only tools: no package of this repository depends on one, and none is vendored.

| Tool (licence) | How it is asked |
|---|---|
| Graphify 0.9.108 (Apache-2.0) | `graphify update` (code only), then `graphify affected` and `graphify path` |
| scip-typescript 0.3.15 (Apache-2.0), read with the scip CLI 0.10.0 (Apache-2.0) | `scip-typescript index`, decoded with `scip print --json` |
| Serena v2.1.0 (GPL-3.0-or-later), run only as an external process | `start-mcp-server --context claude-code --agent-interface tools` over MCP: `find_referencing_symbols`, `find_implementations` |
| aider-chat 0.86.2 (Apache-2.0) | `RepoMap.get_repo_map`, the target file in the chat and its file and name mentioned |
| ast-grep 0.51.1 (MIT), for `bench/structure` only | `ast-grep run -p <pattern> -l <language> --json=stream <files>` (`../structure/README.md`) |
| Codebase-Memory 0.12.1 (MIT), description to code only | `search_graph` with `semantic_query`, over MCP |
| code-graph-rag 0.7.129 (MIT), description to code only | `cgr start --update-graph`, then `semantic_search` over `cgr mcp-server` |
| TypeORM (MIT), the fixture | copied at run time, never committed |

A newer version of a comparator is added as a second column, never by replacing the pinned one.

## How each tool is scored

- Items are `file::name` keys, as in `bench/graph-bench`. Callers are scored at three levels: items, `file:line`
  sites and files.
- **SCIP and Serena answer with references, not calls.** Their answers are scored as returned, so their caller
  precision counts the imports and type uses they mix in; nothing is filtered on their behalf.
- **SCIP:** each non-definition occurrence is attributed to the innermost non-local definition whose enclosing range
  holds it; implementations come from `is_implementation` relationships. Importers are the files with an occurrence of
  a file's module symbol. SCIP has no query for dependents, transitive callers or paths: the harness computes them
  from the index, marked `(derived)`, and Q10 to Q12 from the index, marked `(data)`. Time per question is not
  measured, as the answers are read from the decoded index; the decode time is shown instead.
- **Serena:** a caller is mapped to its enclosing named member, as the truth names callers: its name path is cut at
  the first callback (`<function>`, `map() callback`), then kept to a top-level symbol or its member (a deeper name is
  a local of that member), and a top-level symbol's own local variable stands for that symbol. Serena's 0-based lines
  are converted before sites are scored. `find_referencing_symbols` and `find_implementations` are asked for the whole
  answer (`max_answer_chars`), as every tool is.
  Transitive callers repeat `find_referencing_symbols` from each caller found, marked `(derived)`. Serena has no index,
  so its build columns read `live`; its peak memory is that of the server and its language server over the whole
  session.
- **aider** answers no question directly. It is scored as context: the share of the truth's files its map names, at
  1,024 and 4,096 tokens, inbound (the files of the callers, importers, implementers, dependents or type users) and
  outbound (the target file's own imports). Its build time is the map's own time in a fresh tags cache, without
  Python's start-up.
- **aider runs offline** (#187). Its model only counts tokens, but building it reads model prices from
  `~/.aider/caches/model_prices_and_context_window.json` and downloads them from `raw.githubusercontent.com` when that
  file is missing or more than a day old. `aider-map.py` therefore runs aider with a HOME of its own, a new directory
  under `$TMPDIR` removed when it ends, holding a copy of the price file that ships inside the installed litellm
  (`model_prices_and_context_window_backup.json`), written when it starts. So aider never downloads it, and
  `~/.aider` is neither read nor written. Tokens are counted with the tiktoken files bundled in litellm. Any network
  connection or name lookup in that process fails, and the step fails with it (`not run: ... aider tried to reach the
  network (<host>)`).
- **aider's maps are the same in every run** (#191). They varied between runs, even on one copy, and
  `PYTHONHASHSEED=0` did not help, for three reasons:
  - tree-sitter 0.25 returns each capture's nodes in an order that changes with the process's memory, and aider
    0.86.2's `get_tags_raw` counts the last node of each capture twice, so a different reference was counted twice in
    each run;
  - aider weighs an edge with `num_refs = sqrt(num_refs)` inside its loop over a name's defining files (a set), so the
    weights depend on that set's order;
  - Python's string hashing was random, as `-I` ignores `PYTHONHASHSEED`, and a tag held the absolute path of the
    run's copy.
  
  The harness keeps aider's ranking as it is and fixes its inputs. `aider-map.py` sorts each capture's nodes into
  source order and gives aider file names relative to the fixture root. `run.mjs` runs it with `-s -P`, with no
  other `PYTHON*` variable and with `PYTHONHASHSEED=0`, which `aider-map.py` requires. Each run then makes every map a
  second time, in a second copy of the fixture at another path with a fresh tags cache, and `parity.md` says whether
  every map is the same or names the questions and budgets whose maps differ.
- **ProofMesh's context map** (`get_context_map`, #33) is scored as aider's map is: the question's target file as the focus, at
  4,096 and 16,384 bytes (about aider's 1,024 and 4,096 tokens), asked over MCP in the `data` profile; its rows' paths are the
  files it names. `parity.md` shows both beside aider's, per question and as a mean.
- **ProofMesh** is asked over MCP in its default core profile, as `bench/graph-bench` asks it. Q10 to Q13 are asked of
  `find_unused` (rows tagged `unused`), `find_cycles` (type-only cycles included), `find_entry_points` (rows tagged
  `not_imported`) and `find_hubs` (top 10 by fan-in) (#34), through a second server started with `--tools extra`, so the
  `tools/list` bytes below stay those of the default listing. Graphify's Q10 to Q13 are computed from
  `graph.json`, also `(data)`.
- **ProofMesh through `query_graph`** (#36): each question is asked again as one read-only query, over the second
  server started with `--tools extra`, `PARITY_RUNS` times. A target is named by its qualified name; the queries are
  `queryGraphQuery` in `../graph-bench/lib.mjs`, and each answer is in `out/raw/pm-query-<Q>.txt`. Its own table puts each answer's score
  beside the typed tools' answer and says whether their items are the same, with the median time per question and the p95 over Q1
  to Q12, the questions #36 set its target on. That p95 includes the MCP round trip, as every time here does. Q13 (hubs) ranks every
  use, so its count is cut at max_rows before it ranks (FR963).
- `tools/list` bytes are the bytes of the JSON of the tool array an MCP server lists.
- The one-edit rebuild adds `const parityEdit = "<unique>"` after `super(message)` in the constructor of
  `src/error/TypeORMError.ts` (72 files import it), rebuilds, restores the file with `git checkout` and rebuilds again.
  The tool caches inside the run's copy of the fixture (`graphify-out/`, `.serena/`, `.aider.tags.cache.v4/`) are
  added to its `.git/info/exclude`, so `git status --porcelain` there is empty after the run.

## Latest results

Run on 2026-11-30 (`sh bench/parity/run.sh`, medians of three runs, every comparator at its pinned version), on an Apple M5 Max (18 cores, 64 GB), macOS (Darwin 27.2.0), Node 26.13.1, ProofMesh built at 9f78e51 with the Q7 truth change of #25 (below) on top. Other jobs shared the machine, so the times are higher than on an idle machine. Quality, memory, disk and bytes do not depend on load. Every table of this section is from this one run.

Fixture: typeorm @ 3d55188c0dd1256f520143379ecf97f45e71acba (src/, 504 files). ProofMesh 0.1.0 @ fc33d43. Truth: typescript-checker 6.0.3. Run 2026-11-27 on Darwin 25.6.0 arm64, Apple M5 Max x18, 64 GB, Node v26.13.1.

Versions: ProofMesh 0.1.0 @ fc33d43; Graphify 0.9.108; scip-typescript 0.3.15 (scip CLI 0.10.0); Serena 2.1.0 (claude-code context, tools interface); aider 0.86.2.

### Quality: recall / precision (%)

| Q | class | truth | ProofMesh | Graphify | scip-typescript | Serena | aider |
|---|---|---|---|---|---|---|---|
| Q1 | callers | 48 | 100 / 100 | 100 / 100 | 100 / 51 | 100 / 51 | 1k: in 2% out 44%; 4k: in 2% out 61% |
| Q2 | callers | 78 | 100 / 100 | 99 / 100 | 97 / 97 | 100 / 100 | 1k: in 8% out 22%; 4k: in 15% out 59% |
| Q3 | callers | 18 | 100 / 100 | 0 / - | 100 / 100 | 100 / 50 | 1k: in 0% out 61%; 4k: in 0% out 78% |
| Q4 | implementations | 12 | 100 / 100 | 100 / 100 | 100 / 60 | 100 / 57 | 1k: in 0% out 61%; 4k: in 0% out 78% |
| Q5 | importers | 72 | 100 / 100 | 100 / 100 | 100 / 100 | no tool | 1k: in 0% out -; 4k: in 0% out - |
| Q6 | dependents | 316 | 100 / 100 | 98 / 100 | 100 / 100 (derived) | no tool | 1k: in 0% out -; 4k: in 0% out - |
| Q7 | transitive_callers | 22 | 100 / 100 | 45 / 100 | 50 / 12 (derived) | 95 / 66 (derived) | 1k: in 0% out -; 4k: in 0% out - |
| Q8 | path | shortest 3 | valid 3 hops (shortest 3) | valid 3 hops (shortest 3) | valid 3 hops (shortest 3) (derived) | no tool | no tool |
| Q9 | type_users | 85 | 100 / 100 | 100 / 100 | 100 / 100 | 100 / 100 | 1k: in 0% out -; 4k: in 0% out - |
| Q10 | dead_code | 80 | 99 / 100 | 93 / 94 (data) | 93 / 100 (data) | no tool | no tool |
| Q11 | cycles | 300 | 100 / 100 | 94 / 100 (data) | 100 / 100 (data) | no tool | no tool |
| Q12 | roots | 7 | 100 / 100 | 100 / 78 (data) | 100 / 100 (data) | no tool | no tool |
| Q13 | hubs | 10 | 100 / 100 | 70 / 70 (data) | no tool | no tool | no tool |

(derived): computed by the harness from an index that has no query for it. (data): computed from stored data; no tool answers it. aider is scored as context: the share of the truth's files its map names, inbound and outbound, at 1k and 4k tokens.

### Callers at three levels: items · `file:line` sites · files

| Q | ProofMesh | Graphify | scip-typescript | Serena |
|---|---|---|---|---|
| Q1 | 100 / 100 · 100 / 100 · 100 / 100 | 100 / 100 · 89 / 100 · 100 / 100 | 100 / 51 · 100 / 53 · 100 / 100 | 100 / 51 · 100 / 53 · 100 / 100 |
| Q2 | 100 / 100 · 100 / 100 · 100 / 100 | 99 / 100 · 93 / 100 · 92 / 100 | 97 / 97 · 99 / 99 · 100 / 100 | 100 / 100 · 99 / 99 · 100 / 100 |
| Q3 | 100 / 100 · 100 / 100 · 100 / 100 | 0 / - · 0 / - · 0 / - | 100 / 100 · 100 / 100 · 100 / 100 | 100 / 50 · 100 / 50 · 100 / 40 |

### Context map: the share of the truth's files named, inbound / outbound (%)

| Q | focus | ProofMesh get_context_map 4096 bytes | ProofMesh get_context_map 16384 bytes | aider 1k tokens | aider 4k tokens |
|---|---|---|---|---|---|
| Q1 | `src/globals.ts` | in 72% out 100% | in 100% out 100% | in 2% out 44% | in 2% out 61% |
| Q2 | `src/data-source/DataSource.ts` | in 62% out 57% | in 92% out 100% | in 8% out 22% | in 15% out 59% |
| Q3 | `src/driver/Driver.ts` | in 38% out 89% | in 100% out 100% | in 0% out 61% | in 0% out 78% |
| Q4 | `src/driver/Driver.ts` | in 100% out 89% | in 100% out 100% | in 0% out 61% | in 0% out 78% |
| Q5 | `src/error/TypeORMError.ts` | in 53% out - | in 94% out - | in 0% out - | in 0% out - |
| Q6 | `src/util/StringUtils.ts` | in 9% out - | in 27% out - | in 0% out - | in 0% out - |
| Q7 | `src/util/StringUtils.ts` | in 89% out - | in 89% out - | in 0% out - | in 0% out - |
| Q9 | `src/common/ObjectLiteral.ts` | in 47% out - | in 100% out - | in 0% out - | in 0% out - |
| mean | | in 59% out 84% | in 88% out 100% | in 1% out 47% | in 2% out 69% |

Each map is asked with the question's target file as its focus (aider: in the chat, its file and name mentioned). Inbound: the files of the truth's callers, importers, implementers, dependents or type users; outbound: the files the target file imports.

The 16,384-byte maps stop at 100 rows (`limits.max_rows`), 7 to 10 KB, and a cursor pages the rest. aider's maps are offline and repeatable (#187, #191): two runs in a row gave equal score rows and equal raw maps.

### Cost (medians of 3 runs)

| | ProofMesh | Graphify | scip-typescript | Serena | aider |
|---|---|---|---|---|---|
| Full build | 8.8 s | 3.4 s | 2.1 s | live | 3.2 s |
| Peak memory (largest process) | 448 MB | 186 MB | 444 MB | 163 MB (server and language server, whole session) | 278 MB |
| Disk (own store) | 138 MB | 14 MB | 14 MB | 11 MB | 1 MB |
| No-change re-index | 1.5 s | 238 ms | 2.1 s | live | 448 ms |
| One edit (a statement in the constructor of src/error/TypeORMError.ts) | 4.8 s | 1.2 s | 2.3 s | live | 458 ms |
| ms per question, Q1–Q9 | 4–83 | 132–254 | n/a (decode 294 ms once) | 229–2403 | 56–350 |
| bytes per answer, Q1–Q9 | 384–24534 | 80–25364 | n/a (decode 294 ms once) | 3449–191986 | 3450–5464 |
| `tools/list` bytes (MCP) | 19932 (14 tools) | CLI | index file | 25188 (21 tools) | Python API |

Fixture after the edit step: clean (tool caches graphify-out/, .serena/, .aider.tags.cache.v4/ are in .git/info/exclude).

Q13 scores the ten symbols each tool ranks first against the truth's ten with the most distinct callers and referrers;
recall and precision are both the share of the ten in common. `find_hubs` misses `QueryBuilder.expressionMap`,
`BaseQueryRunner.connection` and `ColumnMetadata`: the first two are properties the truth ranks by their reads, which the
TypeScript adapter does not record as references. Q10's four extras (`EJSONserialize`, `EJSONdeserialize`, `parse`,
`stringify` in `bson.typings.ts`) are used only as `typeof f` in a type (#175), and its one miss, `createConnection`
of `src/globals.ts`, is `possibly_used`: an unresolved call by that name could reach it.

Since #182, property reads and writes are references, and a property's declared type and decorators are used by its class.
A run on 2026-11-27 with that change (`PARITY_RUNS=1`) scores `find_hubs` 90 / 90, against 80 / 80 on main just before
it. It misses only `ColumnMetadata` (the truth's 159 users) and ranks `Document` instead (200 users here, 140 in the
truth, which credits a field's type to its file).

### ProofMesh through `query_graph` (#36)

Q10 to Q13's typed answers are from the structure tools (#34). `PARITY_RUNS=3`; the run is the one above.

| Q | class | ProofMesh (typed tools) | ProofMesh query_graph | same items as typed | ms (median) |
|---|---|---|---|---|---|
| Q1 | callers | 100 / 100 | 100 / 100 | yes | 7 |
| Q2 | callers | 100 / 100 | 100 / 100 | yes | 8 |
| Q3 | callers | 100 / 100 | 100 / 100 | yes | 4 |
| Q4 | implementations | 100 / 100 | 100 / 100 | yes | 4 |
| Q5 | importers | 100 / 100 | 100 / 100 | yes | 6 |
| Q6 | dependents | 100 / 100 | 100 / 100 | yes | 18 |
| Q7 | transitive_callers | 100 / 100 | 50 / 100 | no (+0 −11) | 4 |
| Q8 | path | valid 3 hops (shortest 3) | valid 3 hops (shortest 3) | yes | 14 |
| Q9 | type_users | 100 / 100 | 100 / 100 | yes | 23 |
| Q10 | dead_code | 99 / 100 | 100 / 100 | no (+1 −0) | 8 |
| Q11 | cycles | 100 / 100 | 100 / 100 | yes | 35 |
| Q12 | roots | 100 / 100 | 100 / 100 | yes | 25 |
| Q13 | hubs | 100 / 100 | 100 / 100 | yes | 150 |

query_graph p95 over Q1–Q12, 3 runs each: 35 ms (target 500 ms).

- Q6 and Q11 ask `*1..12` under `max_depth` 12, the depth the typed tools use for them (FR2400). The run before, at 6 hops, missed one dependent of `StringUtils.ts` on Q6 and five files on Q11 that are only in import cycles longer than 6.
- Q7 differs on purpose (FR2401). `analyze_impact` follows calls through the interface member an implementation implements; `query_graph` follows only the calls the snapshot resolved, so it finds the direct callers and misses the callers that reach `camelCase` through `NamingStrategyInterface` (+0 −11 against the truth, which counts dispatch since #25). A query that wants them writes the `implements` hop itself.
- Q10 differs on purpose too (FR2401). It says "top-level" as `f.qualified_name ENDS WITH ':' + f.name`. A module path can hold a dot (`bson.typings`), so a test for a dot in the qualified name would drop real functions. Its one item beyond `find_unused` is `createConnection` (`src/globals.ts:92`). `find_unused` marks it `possibly_used sites=1`, because of an unresolved call by that name: `this.sqlite.createConnection(...)` in `src/driver/capacitor/CapacitorDriver.ts:73`, which calls the Capacitor SQLite plugin. `query_graph` sees no relationship to the function, and neither does the truth.
- Q13 ranks every call and reference by its target. That is tens of thousands of rows, so `count` is cut at `max_rows` (1,000) before it ranks, and the answer says so (FR963). `find_hubs` answers this question.

### Against the study of 2026-11-20 (scenario 3 of #25)

The study's question targets were not kept, so `questions.json` names its own targets in the same twelve classes. **Scenario 3 of #25 is not met and stays open:** 16 of the 21 comparator cells are within one point of the study's figure, and the five bold cells are not, each with a stated cause (below). Recovering the study's targets would close it. ProofMesh is at least its study column on every cell.
On Q1 to Q9, against the study's figures (R / P):

| Q | ProofMesh (study / here) | Graphify | scip-typescript | Serena |
|---|---|---|---|---|
| Q1 | 100 / 100 · 100 / 100 | 100 / 100 · 100 / 100 | 100 / 51 · 100 / 51 | 100 / 73 · **100 / 51** |
| Q2 | 100 / 100 · 100 / 100 | 9 / 100 · **99 / 100** | 100 / 100 · **97 / 97** | 94 / 97 · **100 / 100** |
| Q3 | 100 / 100 · 100 / 100 | 0 / - · 0 / - | 100 / 100 · 100 / 100 | 100 / 50 · 100 / 50 |
| Q4 | 100 / 100 · 100 / 100 | 100 / 100 · 100 / 100 | 100 / 60 · 100 / 60 | 100 / 60 · **100 / 57** |
| Q5 | 100 / 100 · 100 / 100 | 100 / 100 · 100 / 100 | 100 / 100 · 100 / 100 | no tool · no tool |
| Q6 | 0 / - · 100 / 100 | 98 / 100 · 98 / 100 | 100 / 100 (derived) · 100 / 100 (derived) | no tool · no tool |
| Q9 | 100 / 100 · 100 / 100 | 100 / 100 · 100 / 100 | 100 / 99 · 100 / 100 | 100 / 99 · 100 / 100 |

Bold cells differ by more than one point; the scorer was not changed to close them.

- Q2 here targets `DataSource.getMetadata`, which two getters call (`Repository.metadata`, `JoinAttribute.metadata`).
  scip-typescript gives a getter no enclosing range, so it names the class and loses those two callers (ProofMesh did
  too until #127). Graphify's 9% in the study was on another target.
- Serena's Q1 and Q4 precision differ with the target: it lists every import line as a `File` reference, and
  `find_implementations` on `Driver` adds subclasses of implementers and `DriverUtils.buildColumnAlias`.
- Q7 is not in the study's table. ProofMesh's 50% precision was in the truth, not in the product: `camelCase` is called by `DefaultNamingStrategy.columnName` and three siblings, whose callers call them through `NamingStrategyInterface`, and the checker names only the declared interface member. Since #25 the truth rebuilds that dispatch from heritage (`C.m` implements `B.m` when `C` implements or extends `B`; the dispatch hop is an answer item and costs no depth), as Q3 already counts calls through an interface. The truth grows from 11 to 22 items and ProofMesh's 22 rows are exactly those (100 / 100). The answers that follow only direct calls drop: Graphify 45 / 100, scip-typescript 50 / 12 (derived), Serena 95 / 66 (derived). `bench/graph-bench`'s Q7 is unchanged (its target, `isAlive`, is a plain function).
  that `DefaultNamingStrategy.columnName` implements; the truth counts direct calls only.

## Description to code: does meaning search beat concept search? (#248)

```sh
sh bench/parity/install.sh                          # once: adds Codebase-Memory and code-graph-rag with its model
sh bench/parity/run.sh --class description-to-code  # writes out/description-to-code.md and .json
node bench/parity/description.mjs --sample          # the ten items for the owner's spot check
```

- **Items** (`description-items.mjs`): 71 descriptions of a TypeORM symbol written in other words than the symbol's, each with its truth set
  (`file`, qualified name): every member of the set satisfies the description (the 11 driver `escape` methods and the interface; a sequence
  helper of two modules). They were written from the fixture's code before any tool was asked and were not changed after a score was seen.
  **They are not hand-reviewed.** A fixed sample of ten (seed 248, `--sample`) is for the owner to check: D03, D08, D14, D17, D53, D56, D61, D65, D67, D69.
- **Leak check** (`description-leak.mjs`, FR2203): runs first and stops the run (exit 1) when a description shares a stemmed word of four letters
  or more with the qualified name of any of its targets (camelCase split; one ending removed: ing, ion, er, ed, es, s, ly, e). It also stops
  the run when a truth member is not a symbol of the ProofMesh snapshot of the fixture.
- **ProofMesh with the embeddings extension (#435):** `run.sh --class description-to-code` also installs `packages/proofmesh-embeddings` into the run's own data
  directory (`extension add ... --adapter embeddings`, the one step that uses the network: it downloads the 23 MB all-MiniLM-L6-v2 model) and asks
  `search_concepts` with `mode: "semantic"`. The first call embeds the repository and is the column's index build. The verdict line states the
  gap to the best other tool and whether the 10-point bar is met. Run on 2026-11-30 (Apple M5 Max, Node 26.13.1, fixture above): recall at 1 / 5 / 10 of
  14.1 / 40.8 / 47.9 against code-graph-rag's 14.1 / 35.2 / 38 and the default words search's 0 / 7 / 7: 9.9 points ahead at 10, so the bar is met. Other models
  tried on the same items and documents, 8-bit ONNX: jina-embeddings-v2-base-code (162 MB, Apache-2.0) 36.6 / 59.2 / 62, bge-small-en-v1.5 12.7 / 28.2 / 39.4,
  snowflake-arctic-embed-s 8.5 / 25.4 / 32.4. MiniLM was kept for its size and its 15 s index; the jina code model is the swap if recall matters more.
- **ProofMesh:** `search_concepts` over MCP (`--tools all`) with the description as `text`, ten rows; scored on the `full` envelope's symbols,
  bytes and time of the `lean` text an agent reads.
- **Codebase-Memory 0.12.1** (MIT; its release binary, sha256 checked; Nomic `nomic-embed-code` compiled in): `search_graph` with `semantic_query`,
  ten rows. Its README asks for keywords, not sentences, so the description is cut into its content words (three letters or more, a short
  stop list) and sent as one query. Its multi-keyword query takes the minimum cosine, and a word it has no vector for scores about 0, so the
  keywords cancel each other out. A second column asks one keyword per call and fuses the rankings (reciprocal rank, k = 60), which is my
  construction and not the tool's; its recall at 10 moved between 5.6 and 7.0 over repeated runs (ties in the tool's own order).
- **code-graph-rag 0.7.129** (MIT; PyPI, Python 3.12, `semantic` extra): `cgr start --update-graph` builds the graph and the UniXcoder
  vectors (`microsoft/unixcoder-base`, revision `5604afd`, fetched once by `install.sh` into `$PARITY_TOOLS/hf-home`; the run sets
  `HF_HUB_OFFLINE=1`), then `semantic_search` over `cgr mcp-server --read-only`, `top_k` 10, the description as the query. It embeds functions and
  methods only, so the 26 items whose targets are all classes or interfaces cannot be found by it; the table gives both the recall over all
  71 items and over the 45 with a function or method target.
- A comparator that is not installed, at another version, or whose run fails reads `not_run: <reason>` in its column and has no result; no
  API key is passed to any tool, and no tool calls a hosted model.
- An item is a hit at k when any member of its truth set is among the first k symbols; recall is the share of items hit. Each question is asked
  once, after one warm-up call: code-graph-rag keeps the vector of a query text, so a repeated query times its cache.
- Two runs gave identical ProofMesh ranks for every item (SC-003).

Run on 2026-11-30 (ProofMesh 0.1.0, Apple M5 Max, Node 26.13.1, macOS, the TypeORM fixture of this benchmark):

| | ProofMesh concept search | Codebase-Memory semantic_query | Codebase-Memory, one keyword per call, fused | code-graph-rag semantic_search |
|---|---|---|---|---|
| recall at 1 (%) | 0 | 0 | 1.4 | 14.1 |
| recall at 5 (%) | 7.0 | 0 | 4.2 | 35.2 |
| recall at 10 (%) | 7.0 | 0 | 7.0 | 38.0 |
| at 1 / 5 / 10, the 45 items with a function or method target | 0 / 6.7 / 6.7 | 0 / 0 / 0 | 2.2 / 6.7 / 11.1 | 22.2 / 55.6 / 60.0 |
| bytes per answer (median) | 2,281 | 2,353 | 21,144 | 1,440 |
| ms per question (median) | 57 | 39 | 143 | 16 |
| index build | 7.8 s | 1.2 s | 1.2 s | 40.3 s |

**Verdict against the 10-point bar of #248 option A:** concept search trails the best alternative, code-graph-rag's `semantic_search`, by 31
points of recall at 10 (7.0 against 38.0), more than 10, so the extension is warranted: a follow-up issue for an opt-in embedding index.
Read the number for what it is: descriptions with no word of the target's name are the case lexical search cannot serve, by construction
(FR2203), so the class measures what embeddings add, not how an agent usually searches (it names what it knows; the SWE-bench Lite
localisation run in `../localise` is the other half). Codebase-Memory's `semantic_query` is a vocabulary lookup of code words, not a
sentence embedding, and found nothing here. The recall of both embedding tools is also small in absolute terms: 62% of the items are
not in code-graph-rag's first ten.

## Gortex, GitNexus and Codebase-Memory

Run `node bench/parity/agents/run.mjs` to measure Gortex, GitNexus and Codebase-Memory on all thirteen questions above. It builds the pinned fixture if needed and prints the report path. The new measurements include source audits, independently verified path hops, every missing and extra item, hub counts, per-question latency and complete retrieval bytes and tokens. [Method and tool versions](agents/README.md) · [Measured results](agents/measured.md)

### Whole-snapshot Q13

At ProofMesh `bbfcd08` on TypeORM `3d55188c0dd1256f520143379ecf97f45e71acba`, the composed query examined the full population of 26,280 resolved call/reference assertions targeting internal symbols. With `max_rows=10`, all ten returned identities, counts and positions matched an independent SQL grouping of the sealed snapshot. The earlier Q13 result above used the generic 1,000-input cap.

| Snapshot rank | Symbol | Snapshot distinct users | Compiler distinct users |
| ---: | --- | ---: | ---: |
| 1 | Table | 579 | 579 |
| 2 | TypeORMError | 386 | 450 |
| 3 | ObjectLiteral | 321 | 373 |
| 4 | InstanceChecker | 244 | 244 |
| 5 | Query | 235 | 236 |
| 6 | Document | 200 | 140 |
| 7 | TableColumn | 183 | 184 |
| 8 | QueryBuilder.expressionMap | 158 | 158 |
| 9 | BaseQueryRunner.connection | 158 | 158 |
| 10 | BaseQueryRunner.executeQueries | 155 | 155 |

Nine symbols appeared in both top tens. The compiler ranked ColumnMetadata seventh with 159 users. It had 144 in the snapshot. Five consecutive full-envelope MCP calls took 170, 118, 118, 117 and 118 ms (median 118 ms). The server process peaked at 130.4 MiB RSS across all five calls, including startup and SQLite. Measurements used an Apple M5 Max, arm64 macOS and Node 26.13.1, with a 30-second query timeout.

To reproduce from the repository root after `pnpm build`, use an isolated data directory and the pinned parity fixture. The harness checks the ordered result against SQL and scores membership against the compiler independently.

```sh
fixture=$(sh bench/parity/fixture.sh)
measure=$(mktemp -d)
node packages/proofmesh/bin/proofmesh.mjs --data-dir "$measure/data" init
node packages/proofmesh/bin/proofmesh.mjs --data-dir "$measure/data" repo add "$fixture"
node packages/proofmesh/bin/proofmesh.mjs --data-dir "$measure/data" index "$fixture"
node bench/graph-bench/truth.mjs "$fixture" "$measure/truth.json"
node bench/parity/hubs.mjs "$fixture" "$measure/data" "$measure/truth.json"
```

#### Auditing reference ownership (#325)

A fresh index with TypeScript adapter 0.2.9 and the revised compiler benchmark yields 26,254 resolved internal call/reference assertions. The ten ranked identities and counts again match the full SQL grouping. The compiler and snapshot share nine of ten ranked symbols. Q1–Q7 and Q9–Q12 keep their expected answer sets, and Q8 keeps its three-hop shortest path. Use the reproduction commands above with a fresh data directory and regenerate the compiler truth.

The audit joined assertion evidence to compiler occurrences by file and line. At `src/find-options/operator/Raw.ts:25`, ProofMesh now assigns the ObjectLiteral parameter annotation to Raw's implementation symbol. Previously it credited the file. The compiler benchmark gives an overload set one identity and retains both occurrences when one signature mentions a target twice. It assigns the annotation in `EmbeddedMetadata.columns:51` to its class, the type of `Code.scope:329` to its ambient class, and the parameters of an interface's named callback to that member. An initializer belongs to its property. An expression at file scope belongs to the module.

| Target | Snapshot users | Compiler users | Compiler users with constructors grouped into their class |
| --- | ---: | ---: | ---: |
| Table | 579 | 579 | 579 |
| TypeORMError | 386 | 450 | 386 |
| ObjectLiteral | 320 | 323 | 320 |
| Query | 235 | 235 | 235 |
| Document | 200 | 204 | 200 |
| TableColumn | 183 | 184 | 183 |
| EntityMetadata | 146 | 161 | 147 |
| ColumnMetadata | 144 | 148 | 144 |

The last column is a diagnostic. For each compiler target, map each `Foo.constructor` source to the class declaration in the same file, exclude the target itself, and count the distinct remaining identities. The compiler score uses the original constructor identities. For example, it credits the `extends TypeORMError` clause to AlreadyHasActiveConnectionError and the `super()` call to its constructor. The adapter credits both to the class. At EntityMetadata the remaining one-user difference after grouping constructors is the getter and setter for `Alias.metadata` at lines 37 and 41 in `src/query-builder/Alias.ts`. ProofMesh stores one accessor symbol for that pair.

The snapshot top ten ends with BaseQueryRunner.executeQueries (155). In the compiler ranking EntityMetadata enters eighth (161) and executeQueries falls outside the ten. InstanceChecker has 244 users in both, and QueryBuilder.expressionMap and BaseQueryRunner.connection each have 158 in both. On the same M5 Max, the five full-envelope calls took 174, 121, 121, 121 and 120 ms. Peak server RSS was 130.2 MiB.

#### Explicit TypeScript constructors (#328)

On pinned TypeORM `3d55188c0dd1256f520143379ecf97f45e71acba`, adapter 0.2.10 emits 250 explicit constructors. All 364 existing class stable keys match the 0.2.9 snapshot. The compiler and snapshot agree on top-ten membership for distinct users. They still disagree on some individual sources.

A full-envelope MCP `get_relationships` query with direction `in` returned the following rows with no truncation. Every original construction call on TypeORMError is now reachable through its constructor. The class keeps its construction references together with its type and inheritance references.

| Subject and edge type | 0.2.9 rows / distinct sources | 0.2.10 rows / distinct sources |
| --- | ---: | ---: |
| TypeORMError, calls | 428 / 386 | 0 / 0 |
| TypeORMError.constructor, calls | no symbol | 428 / 386 |
| TypeORMError, references | 386 / 386 | 449 / 449 |

The compiler gives TypeORMError 450 class users and Document 204. The snapshot gives 449 and 204. The compiler includes the constructor's `new.target` use in TypeORMError itself. ProofMesh does not record a named-class use there. The site-level audit also found a nested function credited to its outer method, and a callable-type member credited to its enclosing declaration. Equal totals alone do not prove identical owners. The small regression checks exact byte ranges for calls and class ownership of parameter-property annotations.

#### Local TypeScript functions and lexical constructor references (#340, #346)

On the same pinned TypeORM fixture, adapter 0.2.12 adds five local functions and preserves all 7,798 stable keys from 0.2.11. At `src/persistence/SubjectTopoligicalSorter.ts:190`, MCP `get_symbols_at` now returns `SubjectTopoligicalSorter.toposort.visit`. Its outgoing calls include the two constructions of TypeORMError on lines 190 and 196 and the recursive call on line 213. The constructor still has 428 incoming construction sites from 386 distinct callers.

The compiler and MCP `get_relationships` agree on the lexical reference from `TypeORMError.constructor` to the class. MCP `read_evidence` returns `new.target` on lines 12 and 14 of `src/error/TypeORMError.ts`, at UTF-8 byte intervals [356, 366) and [434, 444). The parity score counts that constructor once. The set of distinct users now matches the compiler for TypeORMError (450), Document (204), ColumnMetadata (148) and ObjectLiteral (323).

### Definition lookup by usage position

Run `pnpm build` and then `node bench/parity/definitions.mjs`. The benchmark indexes the pinned TypeORM source in a temporary directory, samples 200 evenly spaced identifier tokens in file and offset order, and sends one MCP request per position. The independent TypeScript language service supplies the expected local declaration file and line or the external module and qualified name. Declaration tokens that refer to themselves are excluded from the recall denominator. The command fails if any eligible position has no answer, any returned target disagrees with the compiler, or p95 reaches 50 ms. The JSON lists unanswered uses under `missing` with their locations and compiler destinations, and incorrect answers under `wrong`.

On TypeORM commit `3d55188c`, 159 positions had an eligible definition. All 77 answers matched (64 local and 13 external), giving 100% precision, 48.4% recall and 9.4 ms p95 across all 200 requests. The tool can answer only positions with retained relationship evidence. Local parameters and variables frequently have no graph symbol.

The SQLite snapshot grew from 69,353,472 to 70,451,200 bytes (+1.58%) with exact TypeScript callee and import anchors. Both versions store 37,925 assertions and 49,530 assertion-to-evidence links. Among these, 4,869 reference assertions have 11,599 subsequent occurrence links. To measure the cost of keeping these uses, we compacted two copies of the same snapshot. In one copy we kept only the first occurrence of each reference and removed newly unreferenced evidence. The complete copy used 64,434,176 bytes and the reduced copy used 61,046,784 bytes, a difference of 3,387,392 bytes. Definition lookup and rename reuse the complete occurrence list.

With contextual TypeScript property writes (#371), the same 200 positions produced 80 correct answers out of 159 eligible uses (100% precision, 50.3% recall, 8.4 ms p95). Both the `synchronize` key in `SchemaDropCommand.ts:34` and the `version` key in `PostgresDriver.ts:247` led to their compiler-selected property declarations. The SQLite snapshot grew from 70,451,200 to 72,245,248 bytes (+2.55%).

With TypeScript local bindings and generic type parameters (#370, #374), ProofMesh answered 147 of 159 eligible positions. All 147 agreed with the compiler (92.5% recall, 100% precision, 18.3 ms p95). The callback parameter at `MigrationGenerateCommand.ts:99:25` and the local constant at `RedisQueryResultCache.ts:92:17` returned observed declaration evidence. The previous sealed snapshot still answered 80 of 159.

The new snapshot retained 12,136 used local declarations and 35,252 use positions. SQLite grew from 72,335,360 to 89,845,760 bytes (+24.2%), including the evidence for each declaration and use. Both snapshots contained 7,803 searchable symbols, 39,314 assertions and 38,383 edges.

With inline properties and default-library references (#375, #376), all 159 eligible uses in the 200-position sample matched TypeScript (139 local and 20 external). Precision and recall were both 100% and MCP p95 was 11.6 ms. The check compares each reported declaration column with the compiler’s name span where a column is available. Remaining sample positions had no eligible usage definition. SQLite grew from 89,845,760 to 97,198,080 bytes (+8.2%). These figures describe the pinned sample.

Use `--holdout` to check 1,000 identifiers at the midpoint of each interval. With TypeScript adapter 0.2.17, 798 positions were eligible and all 781 returned answers matched the compiler (100% precision, 97.9% recall, 13.9 ms p95). The 17 remaining positions had no answer. This is up from 778 matches before the destructured binding and overload fixes (#378, #379). The original 200-position sample still matched all 159 eligible positions. The command prints discrepancies and exits nonzero when it finds any.

With TypeScript adapter 0.2.18 (#385), all 159 eligible positions in the original sample and all 798 in the holdout matched the compiler (14.9 ms and 15.6 ms p95 respectively). Each of the 17 previously unanswered uses was also checked against the compiler's exact declaration path, line, column and source text, with readable evidence at both ends. The snapshot grew from 97,255,424 to 102,899,712 bytes (+5.8%). Both snapshots contain 8,722 symbols, 42,312 edges and 43,243 assertions.

The writer subsequently reduced the same sealed snapshot to 97,783,808 bytes by storing the 392 navigation declarations reached by uses. All 1,033 position links retained their destinations and evidence. Both samples still matched all eligible positions. This saves 5,115,904 bytes against the first format 0.15 writer and leaves 528,384 bytes of growth against the format 0.14 baseline.

### Vue and Svelte composable callers

On the VitePress v1.6.4 client, ProofMesh matched all 23 compiler call sites for ten composables with zero extras. Each composable met the 95% precision and recall target individually. Of those sites, 21 were in Vue components and two in TypeScript files. The Vue and Svelte fixtures each had one call to `useCart`. Both checkers placed it on the initialization of `cart`; the later `cart.add()` calls the returned function. [Pinned client](https://github.com/vuejs/vitepress/tree/1fc537b78cda287fa23c1129a815ad9455fd8106/src/client)

The benchmark selects the first ten exported `use*` functions in the default theme’s composables directory, ordered by file and declaration. It compares the declaration plus each calling path, line and UTF-16 column. On the unmodified Vue sources, it resolves call signatures with the TypeScript program and Vue language plugin used by `vue-tsc`, mapping virtual offsets back to their original files. In separate copies, it adds a distinct TypeScript `this` parameter to each sampled declaration. Both `vue-tsc` and `svelte-check` diagnose invocations at their source coordinates. Existing fixture diagnostics are expected. The benchmark requires each sampled declaration to have a witness and checks both Vue compiler results agree before scoring ProofMesh.

Run from the repository root with Python 3.12+ and a built CLI. The framework compilers are benchmark-only dependencies.

```sh
benchdir=$(mktemp -d)
git clone --depth 1 --branch v1.6.4 https://github.com/vuejs/vitepress.git "$benchdir/vitepress"
npm install --prefix "$benchdir/tools" --ignore-scripts --no-audit --no-fund \
  vue-tsc@3.2.4 typescript@5.9.3 vue@3.5.25 svelte-check@4.3.4 svelte@5.45.2 \
  vite@5.4.14 @types/node@22.13.4 @vueuse/core@12.7.0
pnpm build
python3 bench/parity/components/callers.py --vitepress "$benchdir/vitepress" \
  --node-modules "$benchdir/tools/node_modules"
```

### Function metrics (#259)

Snapshot format 0.16 stores five integer metrics on each function, method and constructor (FR2307: no more than 1% growth on the parity fixture). On the fixture at commit `3d55188c`, 2,716 of 3,530 functions, methods and constructors were counted; the other 814 have no body (interface members, `declare` typings and overload signatures) and say `not_available`. A copy of the sealed snapshot with the five columns dropped, both vacuumed, measured 90,734,592 bytes against 90,791,936 with them: 57,344 bytes, +0.063%. The metrics process parsed the 335 TypeScript files holding those functions in 4.2 s on an Apple Silicon laptop, about 1 s beyond parsing alone; an index after an edit reuses the counts of every file whose content and spans are unchanged.
