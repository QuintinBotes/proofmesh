# Operations: supported platforms, index progress and jobs, indexing a commit, moving a repository, backup, restore, retention, client configuration

## Supported platforms (#890)

macOS and Linux are supported; the pull-request CI runs on Linux (`.github/workflows/ci.yml`). Windows is unsupported for now and untested: the index host samples adapter memory with `ps` and stops adapters by process group, and paths, signals and file cloning are POSIX-shaped. Whether it works there, and what does not, is tracked in #890.

## Index progress and jobs

`proofmesh index` writes a progress line to stderr each time the phase changes, with done and total where they are known: `discover`, `capture`, `initialize` and `analyze` for each adapter, `write` (resolving and writing relationships, with progress every 25,000 of them), `metrics` (files newly measured from captured text), `check` (validating the snapshot, filling aggregates and planner statistics) and `seal`. While a phase runs it repeats the latest line every five seconds, so a long run is never silent; a running adapter's line adds its languages, files a second and an estimate of the time left (`analyze csharp 400/28000 (csharp: 6.2 files/s, about 74m left) (still running)`), and holds figures only, never source text. stdout keeps only the summary. The summary adds how long each phase took, the seconds per analysed file of each adapter, and the peak resident memory of each adapter process, sampled with `ps` every three seconds and once at the end. Where `ps` is missing the memory line is left out, and processes an adapter starts itself, such as build servers, are not counted.

The metrics process reads one file at a time. If it stops answering for a minute, the index stops it and warns which files still have unavailable metrics. On SIGINT, SIGTERM or SIGHUP, the outer CLI gives the index host five seconds to exit and then stops it forcibly if needed.

C# initialization reports files loaded, files whose declarations were indexed, and framework rule work completed. The write phase reports grouped imports, relationship sites, documentation comments, body hashes, metrics, search terms and database indexes as they are written. Counters start over for each stage. The phase timings in the summary still cover the whole initialize and write phases.

Every index the CLI runs is an index job, requested by the operating-system user, like the jobs `request_index` starts. `proofmesh status` and `workspace_status` (in `data.jobs`) list the repository's jobs that are queued or running, with start time and phase, and `get_job` reads one. Before a repository has its first snapshot, a tool's `SNAPSHOT_UNAVAILABLE` refusal names the running job and its phase instead. When no job is open and the last one to end ended `failed` or `interrupted`, the refusal names that job, when it finished and its error (`last index job <id> failed at <time>: <error>`), with `job_id`, `job_state`, `job_finished_at` and `job_error` in its details; with no job at all it says to run `proofmesh index` first. When a snapshot exists but the last index job failed, the tools still answer from that snapshot, and `proofmesh status`, `status --fresh` (`failed_job` in its JSON) and a `workspace_status` limitation name the job in the same words. A command given `--json` that fails prints the error JSON on stdout as well. A job is running only while its process holds the repository's index lock (`locks/index-<repository id>.lock` in the data directory, which records the pid, host and the process start time), so a job whose process crashed or was killed reads `interrupted` and is no longer listed. The index writes its job's outcome before it frees the lock, so a job that finished never reads `interrupted`. Indexes of different repositories run at the same time. A second index of a repository waits for the first (its job stays queued, with a heartbeat), or with `index --no-wait` exits `INDEX_IN_PROGRESS` naming the running pid and start time; a lock whose process is gone is taken over and the run says so. An index that fails because an adapter died keeps the facts of the batches that finished (in the fact cache and in the checkpoint), says how many, and the next `index` resumes from them; the previous snapshot stays current. `index --allow-partial` instead publishes what was analysed: the files the adapter did not reach are `failed` with `adapter_died`, the snapshot's meta `partial` and the job result name them, every answer from it carries a `partial:` limitation, and the next index asks the adapter again. `gc` and an index exclude each other. `PROOFMESH_BUSY_TIMEOUT_MS` is read only with `PROOFMESH_TEST_HARNESS` set.

A job records `progress_at`, the last time it reported progress, and `phase_started_at`; a running job reports at least every five seconds while an adapter analyses, and at least every five seconds in any other phase that can fire a timer (capture every thousand files), so a `progress_at` that stops moving means the run is stuck, not slow. `elapsed_ms` is the time since it started, or its whole run once finished. When analysis starts, `plan` says per adapter whether the run is `incremental` or `full`, how many files it re-analyses and how many replay cached facts. A finished job keeps the number of files indexed in `done` and `total`, and its result says how many files were reused and analysed. `get_job` reads the catalog, so it answers before the repository has a snapshot. While an adapter analyses, `adapters` holds, per adapter, the same figures the index prints: `language`, `done`, `total`, `files_per_second` and `eta_seconds` (null until a file is done), refreshed every five seconds; only adapters that are analysing now are listed, and `progress_at` moves on every tick in every phase.

`proofmesh index <repository> --timings` also prints, after the summary, how long each stage took in milliseconds: discover, capture, prepare, `initialize` and `analyze` for each adapter, each stage the write names (relationships, grouped imports, documentation comments, relationship sites, body hashes, metrics, search terms, database indexes, module cycles, and in a patch uncited evidence), and each stage of check and of seal, with their total. The Observatory's Galaxy and Terrain layout are not an index stage: `proofmesh serve` builds them as it starts, and the first view builds them otherwise, from the sealed snapshot. An adapter that times its own work (the TypeScript adapter: reading sources, creating programs, declarations, outlines, cache keys, analysis) has a second block of those figures, which lie inside its initialize and analyze lines. Use it to see where a slow index spends its time.

`proofmesh index <repository> --warm` (or `PROOFMESH_WARM=1`, which the plugin's re-index hook sets) keeps the TypeScript and C# adapters running after the index, each as a warm process for that repository and data directory, and the next warm index connects to them instead of starting the adapters. The TypeScript process keeps only the files it parsed and bound, checks each against its text on the next index, and so parses and binds only what changed. The C# process keeps each `.cs` file's parsed tree, the reference assemblies it read and each project's compilation; the next index replaces only the trees of the files whose text changed, and builds a project's compilation anew from the kept trees when a `.cs` file is added or removed. It drops all of it, and loads as a cold process does, when a project file (`*.csproj`, `*.props`, `*.targets`, a solution, `global.json`, `nuget.config`), a `packages.lock.json`, the analysis mode or the adapter configuration changed, or a Razor file was added or removed; it leaves after an index that loaded C# extensions, which a running process cannot load again. Either way the snapshot is the one a cold index seals. It listens on a socket in `/tmp/proofmesh-<uid>` (a directory only you can reach), serves one index at a time, and leaves after 15 minutes without an index (`PROOFMESH_WARM_IDLE_MS`) or once an index has left it over its adapter memory budget resident (half of this machine's memory, 8 to 32 GB, or the `--memory-mb` setting; `PROOFMESH_WARM_MAX_MB` overrides it). The next index names a process that left for that cap at info level, with its resident size and the cap, and loads the adapter cold. Another build of an adapter, Node, TypeScript or the installed .NET runtimes, or another adapter budget, starts a process of its own and asks the old one to leave. When the process is gone, busy or fails, the adapter starts cold as it does without `--warm`. On Windows every index is cold.

## Adapter memory budgets

Each adapter process runs under a budget in MB of resident memory. Unless a setting names one, it is half of the machine's physical memory, at least 8192 and at most 32768: 24576 on a 48 GB machine, 8192 on 16 GB. The C# adapter compiles every project in one process and keeps the compilations, so about 30,000 files need an estimated 6 to 10 GB. The host enforces it four ways, and the enforcement is sampled, not kernel-enforced (macOS has no cgroups, and a Linux address-space limit is not reliable for Node or .NET): it sums the resident memory of the adapter's whole process group, so a Pyright or MSBuild child counts, with one bounded `ps` call every three seconds and stops one that passed the budget with SIGKILL; it takes the same sample at the end of every batch, before accepting its results, and rejects a batch that ended over budget; it starts Node adapters with `--max-old-space-size` and the C# adapter with `DOTNET_GCHeapHardLimit` set to the budget, and an adapter that exits 137, is killed by a SIGKILL the host did not send, or writes an out-of-memory message under a budget counts as having passed it. A spike that ends between two samples is seen only by the engine limits. A platform without `ps` has only the engine limits. The C# adapter also bounds its own parallel binding by the budget (#799): while its managed heap is past half its memory budget (the heap limit the host sets; the machine's memory when run without one), it binds the files of a request one at a time instead of on every core, and the framework rules of a project bind each file themselves and let the bound bodies go instead of sharing models bound up front, so the bound bodies of many files are no longer held at once. Below half the budget it binds on every core as before. While a request runs, the adapter repeats its latest progress every ten seconds from a thread of its own, so workers waiting on that lock cannot keep it silent past the host's 60 s limit (#922). The facts do not depend on which way a file was bound. The adapter also runs with blocking (not background) garbage collection, which kept the heap from growing while every core bound bodies. On the synthetic large tier (below) at 300 projects and 29,000 files the adapter peaked at 1.97 GiB (2 s samples), against 1.70 GiB before #627 and 2.55 GiB with #627 alone, with the framework phase in 14 s and analysis in 54 s (103 s and 185 s before #627) on a shared 18-core machine; under a 2,560 MB budget it finished with no file failed, at 2.0 GiB, in 3m54s of framework and 2m39s of analysis.

An adapter that passes its budget is started again with half the files of the batch that did it, and with batches of that size for the rest of the run, so no file fails for memory until a single file does. A file that passes the budget alone fails with `memory_budget`; every other file is analysed, and the language census counts the failed file. An adapter that passes its budget while loading the project, which is while starting or answering `workspace` and so before its first batch, fails all its files with `memory_budget` at once and is not started again: a smaller batch cannot shrink the load. The index then prints the load peak and the `repo config` command that raises the budget. The facts sealed under a budget are those of an index without one. The index prints each overrun, names it in the job's result (`memory_restarts`, also for an adapter that failed while starting or answering `workspace`, with its budget and peak), and the error names the adapter, the budget and the peak resident memory. Because a file failed under one budget is not the answer under a larger one, the budget is part of a snapshot's identity: raising it indexes again, and replays the cached facts of every file that did not fail.

Raise a budget for one repository and adapter with `proofmesh repo config <repository> --adapter <id> --memory-mb <n>` (it keeps the rest of that adapter's configuration), or for every adapter, the conformance kit and `proofmesh adapter check` with the environment variable `PROOFMESH_ADAPTER_MEMORY_MB` (a whole number of MB). A budget set too low for an adapter to start costs that adapter's files, so raise it when the run reports `memory_budget` for many files.

The index summary prints each adapter's budget and whether a setting or the machine chose it (`adapter memory budget csharp 24576 MB (half of this machine's memory, 8 to 32 GB)`), and `get_job` carries the same in the job's `plan` while it runs and in its `result` after.

## Choosing which paths are indexed (#886, FR9530 to FR9541)

Discovery leaves out what git ignores, `node_modules`, `dist`, `bin`, `obj`, vendored code and build output. To leave out more, or to read less of a large monorepo, name a scope:

- `proofmesh repo config <repository> --include 'services/payments/**' --include libs --exclude legacy --exclude '**/*.generated.ts'` stores it (each flag takes one glob and repeats; a new call replaces the whole scope). `--clear` removes it. The next index rebuilds.
- A tree can carry the same lists in `.proofmesh/config`, a YAML file with `include:` and `exclude:` lists, so a team shares them. A scope stored with `repo config` replaces the file's; with neither, nothing is left out. An invalid file or glob stops the index, naming the file.
- Globs are `*` and `?` inside one path segment and `**` for any number of segments, written from the repository root. An exclude without a `/` names a file or directory at any depth, as in `.gitignore` (`legacy`, `*.gen.ts`); an include always starts at the root (`libs` is the top-level `libs`). A glob that names a directory takes everything in it. Negation, character classes and braces are refused. An exclude wins over an include.
- An include selects source files. Configuration, manifests and ownership files that say how included code resolves (`tsconfig.json`, `package.json`, `.proofmesh/`, `.github/CODEOWNERS`) are still read; an exclude removes them as well.
- A directory the scope leaves out is one `excluded` entry with rule `config:include` or `config:exclude` and is never read, so a scope also makes an index faster; a file outside it is `excluded` with the same rules. The language census counts them (a directory under extension `(out-of-scope directory)`).
- The scope is part of the snapshot's identity and of its recorded analysis configuration (`workspace_status` shows it), so changing it indexes again and `--clear` returns to the unscoped snapshot; an unscoped snapshot is unchanged by this feature. A change under an excluded path does not make the snapshot stale.
- Every answer from a scoped snapshot, compact and lean included, carries a limitation naming the scope: a caller, importer, test or reference outside it is not seen, so "none" never covers it. `find_unused` adds that callers outside the scope were not read, so a symbol it lists may be used there.

## Index host heap

The process that runs `proofmesh index` holds every relationship in memory until the write, which extrapolates to about 5 GB at 30,000 C# files, above Node's default heap of about 4.2 GB on a 48 GB machine. `index` therefore starts itself again under `--max-old-space-size` from the same rule as the adapter budget (half of physical memory, 8192 to 32768 MB); `PROOFMESH_HOST_MEMORY_MB` (a whole number of MB) sets it instead, and the summary prints the heap. A host that runs out of heap fails with `BUDGET_EXCEEDED`, detail `host_out_of_memory`, naming `PROOFMESH_HOST_MEMORY_MB`, and its job is marked failed, rather than leaving a crash and a job that only later reads as interrupted. The outer process passes on SIGINT, SIGTERM and SIGHUP; if it is killed with SIGKILL its host is not.

## Synthetic large tier

`node bench/graph-bench/synthetic-large.mjs --projects N --files M [--out result.json] [--adapter <entry>]` generates N C# web projects, each referencing the one before, holding M files in all, indexes them, and prints the time and the peak resident memory of the index host and of the adapter beside the budget and heap in force. Each file holds a service and its interface that call the one before (with LINQ, async and a lambda), every fifth file an ASP.NET controller over its service, and each project registers its services for injection. Run it by hand with the C# adapter built (for example `--projects 300 --files 29000`) to check the defaults against numbers; the tests run a three-project version with a stand-in adapter.

Cold time: it has a target of 15 minutes for 29,000 files on 8 cores. Measured (#627) at `--projects 300 --files 29000` on an Apple M-series machine with 18 cores and 64 GB, shared with other work (load average 8 to 33): 188 s cold, adapter peak 2.6 GiB; 543 s before #627. The C# adapter binds each project's files on every core before the framework rules read them (they share one semantic model per file), analyses the files of each request on every core, is asked for 100 files a request, and the cached facts of each batch are written 32 at a time. `index --timings` reports `initialize csharp: loading`, `declarations`, `framework` and `units` (which files leave their project's unit, #1268) apart from `analyze csharp`.

No time or size budget is promised before the large tier has measured one. Measured so far: the Python adapter took 41 s for 71 files of a public command-line library, about 0.6 s a file, so a 10,000-file Python repository takes more than an hour; a 6-file fixture took 0.41 s a file (the index summary's `adapter seconds per file` line gives the figure for any run). The owner sets time budgets from the large tier's first results.

## Large benchmark tier

`sh bench/graph-bench/run-large.sh [<clone-or-url> [<copy-dir>]]` indexes a pinned public repository of more than 20,000 source files in several languages (dotnet/aspnetcore at the commit named in the script, MIT licence) three times on an empty data directory, and edits one file for each run's incremental index. It writes `bench/graph-bench/out/large.md` and `large.json` with the median of the three runs for the cold index time, the peak memory of each adapter process, the store size, the time and files re-analysed for the edit and the seconds per file of each adapter, and the machine that ran it. It needs a machine of 16 GB or more and the .NET SDK, and is run by hand: it is not part of `pnpm test` or `run-all.sh`.

## Giant repositories

`sh bench/graph-bench/run-large.sh table [vscode roslyn kubernetes rust-analyzer]` (#628) indexes microsoft/vscode 1.149.0, dotnet/roslyn at a pinned commit, kubernetes/kubernetes v1.37.3 and rust-lang/rust-analyzer 2026-11-30 one at a time, from a depth-1 clone in a temporary directory that is deleted after each, under the shared benchmark lock (`bench_lock.py`). It writes `bench/graph-bench/results/large-table.md` and `.json`: cold time, peak memory of the process tree and of each adapter, the tier reached per language from the census, failures and fallbacks, and the 1-minute load at start, highest and end (a row is marked CONTENDED when the highest load passed the core count: compare such a time only with other contended ones). Re-run it before each release. A repository is held to its tier and a cold-index budget at 18 cores: vscode 30 min and precise, roslyn 45 min and precise, kubernetes 15 min and rust-analyzer 10 min at the scip tier, since Go and Rust have a precise tier only through an imported SCIP index (#896, #897). For those two the table first produces the index: scip-go v0.2.9 in a pinned golang 1.26 container (kubernetes vendors its modules), and the image's own rust-analyzer 2026-11-09 in the pinned rust container (build scripts and procedural macros on, as `run-lang.sh` runs it, where `proofmesh scip run` turns them off), each on a read-only mount of the clone with `--network none` (the image, the pinned scip-go archive and the crates are fetched once online first, as `run-lang.sh` does). It names the index with `proofmesh scip add` and then indexes. The cold time includes the import and not producing the index, which the row reports separately with the index size; a time cap stops an indexer that runs too long. An indexer that cannot run (no Docker, no image) is reported in the row as unavailable and the row stays at the syntax tier. scip-go indexes the root module only, so kubernetes' staging modules stay at the syntax tier. The budgets are provisional until the first uncontended run sets them from the measured times; a run still going at twice its budget is stopped and recorded as a miss.

## Registered roots

`proofmesh repo add` and `repo list` warn on stderr when a root is under a temporary directory and may disappear, when it no longer exists, and when the registered name differs from the root's directory name; stdout keeps the id or the list. `proofmesh --version` prints the version.

## Indexing a commit

`proofmesh index <repository> --rev <commit-ish>` indexes a commit instead of the working tree. It resolves the name with `git rev-parse --verify <rev>^{commit}`, writes that commit's files into a private directory under the data directory's `staging/` through a temporary index file (`git read-tree`, then `git checkout-index --prefix`), indexes that directory, and deletes it afterwards, also when the index fails. Nothing is written to the registered working tree, its HEAD or its index, and none of its files is read, so uncommitted edits and untracked files stay out of the snapshot. Git LFS files are indexed as their pointer files, since fetching their content could reach the network; submodules are not included.

The snapshot keeps the registered repository's id and becomes current, because it is what the person asked for. Its `commit` is the resolved sha, its `ref` is the branch or tag the name pointed to (`detached` for a sha or an expression such as `HEAD~1`), and `behind_remote` counts how far that commit, not the working tree's HEAD, is behind the remote default branch. `proofmesh status` prints the commit. Strict freshness compares the snapshot with the working tree as always, so while the working tree is elsewhere a strict query is refused as stale and starts an index of the working tree, and `proofmesh watch` re-indexes the working tree on its next check. Installed packages and other external inputs are read from the registered working tree, as for any index.

With `--keep-current`, the repository's current snapshot stays the one it was before; when it had none, the commit's becomes current. `impact_completeness` indexes a commit this way, and so does `proofmesh completeness`, which indexes the head before the base. The index job's result names the commit, which is how a later query finds that commit's snapshot (FR109).

## Impact completeness in a pull request

`proofmesh completeness <repository> <base>..<head> --format <f>` prints the answer in one of five forms (FR2140): `lean` (the default), `json` (`--json`), `markdown`, `sarif` and `github`. The Markdown report (FR2141) starts with the hidden line `<!-- proofmesh:impact-completeness -->`, then a one-line verdict (`2 dependents are neither changed nor tested`), a table of those dependents (symbol, `path:line`, relation, basis, and the changed symbol they depend on, `deleted` for a deleted one), collapsed sections of the tested dependents with the test that reaches each and of every changed symbol, the commits and snapshot ids of both sides, the indexes this run had to make and how long each took, and the limitations. The same two snapshots give the same report. Past `--max-bytes` (default 60000, under GitHub's comment limit) rows are cut, the changed symbols first and the neither rows last, and each cut table says exactly how many rows it left out. `sarif` is SARIF 2.1.0 with one result per neither dependent at its site under rule `proofmesh/untested-dependent`, level `warning`, or `note` when the row is inferred (FR2142). `github` prints a `::warning` workflow command per neither dependent (`::notice` when inferred) and, inside GitHub Actions, appends the Markdown report to `$GITHUB_STEP_SUMMARY`. The exit codes stay those of FR114.

`proofmesh tests <repository> --changed <base>[..<head>] [--depth N] [--json]` prints each test file that reaches a changed symbol or one of its dependents to `--depth`, once, sorted: what `find_tests` finds for them, in the snapshot of their side (FR2143). With `--json` each file carries the changed symbols it reaches and the evidence kind. It exits 0 when answered, 2 on a usage or index failure, and 3 when the list may miss tests: a changed file no adapter analyses, a language whose calls are not resolved, or a search cut short, each printed on stderr as `# incomplete: <reason>`, so a job can run the full suite instead.

`proofmesh completeness <repository> --branches [--depth N] [--json]` compares each local branch that has commits the checked-out branch lacks from their merge base, and ranks them by blast radius (changed symbols with a dependent neither changed nor tested), then by the changed symbols each shares with the other branches, as a merge-order risk list (FR2146). It reads local refs only and fetches nothing.

`docs/proofmesh/ci/` holds a GitHub Actions workflow and a GitLab CI job to copy (FR2144); neither runs in this repository. The workflow runs on `pull_request`, restores the data directory from the cache, annotates the diff, writes the step summary and posts one comment, edited in place with `gh pr comment --edit-last`, using only the workflow's token; on a fork, whose token cannot comment, the report stays in the step summary. The GitLab job keeps the report as an artifact and posts a note only with a token variable the project sets. CI never grants build evaluation, so without the .NET SDK C# is read by the syntax tier. No ProofMesh command opens a network connection; the workflow's `gh` or API step posts (FR2145).

## Moving a repository

`proofmesh repo move <repository> <new-path>` re-roots a registration, for a checkout that moved or a second clone you want to index instead. The new path must be the top of a working tree of the same git repository: it shares the registered root's git directory (`git rev-parse --git-common-dir`), or, when the old root is gone or another clone is named, it holds the commit of the current snapshot. Otherwise the move is refused. The repository keeps its id, and with it its snapshots, notes, observations, SCIP indexes and workspaces. Build-evaluation trust does not move: it was granted for the old checkout, so the move revokes it, and a person grants it again for the new one. The old root can then be registered again with `proofmesh repo add`, as a new repository with another id.

## Backup and restore (FR050)

`proofmesh backup <dir>` copies the catalog through SQLite's online backup API, so it is consistent while a server or watcher runs, then every sealed snapshot, link file, evidence object and token, and writes `backup-manifest.json` with a sha256 per file. Staging files and temporary objects are not backed up, nor `staging/store`, where each adapter keeps work between indexes of a repository (the TypeScript adapter keeps its declaration pass there, #687): it only saves time, so deleting it changes no fact and the next index rebuilds it.

`proofmesh restore <dir> --into <data-dir>` verifies every hash first and copies nothing if one fails; the target must be empty. The restored directory is a full data directory: queries answer from it at once.

## Starting from a snapshot built elsewhere (FR1080 to FR1085)

A fresh clone, or a CI job, can start from the snapshot a teammate or another job built for the same commit instead of indexing:

```
# where the snapshot was built
proofmesh snapshot export <repository> --out app.pms            # the current snapshot; --snapshot <id> for another
# on the clone, checked out at the same commit, with its own data directory
proofmesh init && proofmesh repo add <clone>
proofmesh snapshot import <clone> app.pms
```

The file holds the sealed snapshot and a manifest: its commit, each adapter's id, version and code hash, the content hash of every file it read, its origin (repository id and name, a writer, and the snapshot's own publish time) and hashes over all of it. The writer is `proofmesh` unless you pass `--writer NAME`, free text that is written into the manifest as given, so do not put a secret in it. No user name, host name or path is written by Proofmesh, and exporting the same snapshot twice gives the same bytes. `origin.repository_name` is the name the repository is registered under, which is the folder's name unless `proofmesh repo add <path> --name N` gave another; there is no option to leave it out or to rename a registration, so register the repository under the name you want to share before exporting. Format 0.2 also carries reusable per-file adapter facts. Pass `--include-source` to export the selected snapshot’s original source files for offline evidence reads. Moving it is up to you; no server and no network are involved.

Import refuses, with the reason, and changes nothing when:

- a hash does not match (`the file is corrupt: ...`), or the file is not a snapshot export;
- the snapshot's format, its tables, or this build's analysis versions differ (carry snapshots between data directories of the same release);
- the clone is not at the snapshot's commit (both commits are named);
- an adapter it was built by is not installed here, or its code differs from the one installed here;
- the repository already has a snapshot: an import never replaces one. Use a fresh data directory, or index instead.

A file edited in the clone before import is published stale: import prints it, and every answer says so. By default, evidence uses matching files in the clone. With `--include-source`, a stale file’s evidence can show the original snapshot bytes, verified against their digest. Every answer from an imported snapshot carries `snapshot.imported` (origin, time, stale count), a first limitation beginning `imported:` and, in lean text, `imported` in the header line. The digests show that the file is the one that was exported and unchanged; they do not show who exported it, so its facts are only as honest as the data directory that built it. Import never grants build evaluation and runs no code. The next `proofmesh index` seals a local snapshot. It reuses per-file facts whose adapter, analysis mode, configuration, file and dependency inputs still match, and recomputes workspace facts. Older 0.1 archives carry no reusable facts and require a full first index. Retention (`gc`) keeps fact objects referenced by retained snapshots.

### Reading a snapshot export without Proofmesh (FR9777)

The file is, in order: the line `proofmesh-snapshot 0.2`; one line of JSON, the manifest (`schemas/snapshot-export/0.2.schema.json`); `store.bytes` bytes, the sealed snapshot, an SQLite database whose sha256 is `store.sha256`; then each entry of `objects[]` in manifest order, `bytes` long and named by its `sha256` (gzip-compressed when the entry has `encoding: "gzip"`, and then `sha256` is that of the expanded bytes; per-file adapter facts, and with `--include-source` the source files). The file ends after the last object. To read it, split off the two lines, take the next `store.bytes` bytes to a `.db` file and open it with any SQLite 3 library. The store's tables (`file`, `symbol`, `assertion`, `evidence`, `assertion_evidence`, `assertion_candidate`) are those of `schemas/snapshot-format/<manifest.snapshot.format_version>.sql`, and that layout changes with the snapshot format; to cite facts without depending on it, use the fact export below.

## Exporting facts with their evidence

```sh
proofmesh export my-repo --format facts --out facts.jsonl [--path-prefix src/core] [--snapshot ID]
```

JSON Lines, one JSON object per line (`schemas/fact-export/0.1.schema.json`, version `fact_export` in `list_queries`' `contract`). The first line is `{"record":"header","schema_version":"0.1","snapshot":...,"commit":...}`. Each later line is one assertion: `id`, `type`, `origin` (what produced it: `syntax`, `semantic_resolver`, `framework_adapter`, `contract_match` and the rest), `resolution`, `basis` (`observed`, `inferred`, or null when unresolved), `reason`, `adapter`, `adapter_version`, `analysis_mode`, `source` and `target` (the same identities as the CSV export's), `evidence` and `candidates`. Every evidence row has `path`, `start_line`, `end_line`, `start_byte`, `end_byte` (exclusive), `object_hash` (the sha256 of the file's bytes the range was read from), `source_kind`, `extractor`, `extractor_version` and `analysis_mode`. A candidate or ambiguous assertion lists its ranked `candidates` (`stable_key`, `rank`, `reason`); every other has an empty list. Changes are additive within 0.x; ignore fields you do not know. The same snapshot exports to the same bytes. No source text is in the file.

## Architecture and API docs from the graph (#607; FR5700 to FR5707)

```sh
proofmesh docs my-repo --out docs/generated
```

Writes `architecture.md` and `api.md` from the repository's current snapshot. Both name the repository, the snapshot id and the commit, and the same snapshot renders the same text. No model writes any of it: each bullet is a row a query tool returned (`query_graph`, `find_rules`, `get_orm_loads`, `get_table_reach` and the service identity map), cited as `path:line`, and what the graph could not say is listed under Limits.

`architecture.md` has the Terrain areas (the first two directories of a file) and the imports and project dependencies between them, the service identity declared in `.proofmesh/services.yaml`, workloads, deploy files and jobs, environment variables with where each is read and set, and the business-rule candidates per area, labelled inferred. `api.md` has each endpoint with its handler, the message channels with their publishers and consumers, and each table with its entities, readers and writers, the endpoints and jobs that reach it, and its schema where DDL or migrations declare one. Limits name the endpoints with no resolved handler, the tables with no declared schema, sections with nothing in them, rows a cap cut (25 rules per area, 200 tables) and the searches a limit stopped.

The files are local: nothing leaves the machine unless you move it. They are not covered by the export allowlist and redaction (#596), which govern `proofmesh export` only, so review them (table, entity and symbol names appear) before they are shared; each file says so in its header. Not covered: formats other than Markdown, and code the adapters do not read.

## Exporting a query diagram

```sh
proofmesh export my-repo --format mermaid --query '{"tool":"get_relationships","input":{"path":"src/index.ts","direction":"out"}}'
```

Paste the output into a Mermaid code block. Use `--format dot` for Graphviz, or `--format mermaid-sequence` for the hops of a `trace_paths` query in order. The CLI and the MCP tool `export_graph` produce the same text. Use `--max-nodes N` to change the default limit of 40 nodes. Larger answers collapse by directory and the diagram names each collapsed group. Use `--direction TD` for a top-down flowchart. The first comment records the snapshot, commit and query tool.

## Exporting a graph for Gephi or Neo4j

```sh
proofmesh export my-repo --format graphml --out graph.graphml
proofmesh export my-repo --format csv --out graph-csv --path-prefix src/core
```

Use a new output path for each export. `--format csv` writes a directory, so `--out` names a directory and a path ending in `.csv` is refused. Both formats read the current sealed snapshot. Add `--snapshot ID` to repeat an earlier export. The snapshot ID and recorded Git commit travel with the graph. The CSV directory also contains `metadata.json`, including for an empty selection.

GraphML opens as a directed graph. Filter nodes by `entity=symbol` to count declarations. File endpoints, external dependencies and boundaries have their own entity types. Each edge represents one assertion and records its resolution, basis when available, and first evidence location. A candidate or ambiguous assertion also carries its ranked candidate stable keys as JSON. With `--path-prefix`, the graph includes declarations under that path and both directions of crossing relationships. The far local endpoint carries `external_to_export=true`. Source text stays in the evidence store.

To load the CSV export into Neo4j 5.26 or later, copy `nodes.csv` and `edges.csv` to the database's import directory, give the database process read access, and run `cypher-shell -f graph-csv/load.cypher` with your database credentials. The loader identifies a node by snapshot and ID so loading the same export again preserves counts.

## Retention and garbage collection (FR051)

`proofmesh gc [--keep N] [--dry-run]` keeps the newest N published snapshots per repository (default 3) and retires the rest, deleting their sealed files, then deletes evidence objects no remaining snapshot references. It never retires the current snapshot, a pinned one (`proofmesh snapshot pin <id>`), or a member of a recorded workspace link file, and it refuses to run while an index holds a lock; an index started while gc runs waits for it. `--dry-run` lists what would go. A retired snapshot keeps its catalog row, so its id still names what existed.

`--records-days D` (default 30) sets how long query records and session trails are kept. gc deletes the ones recorded more than D days ago. Before this option, query records were kept forever. `proofmesh trail purge [--session <id>]` deletes trails at any time (FR612). The subjects `proofmesh mcp` recorded for a query go with its query record, and `trail purge` deletes them with the session's trail (FR1945).

## Client configuration (A13, FR041)

`proofmesh mcp-config [--client claude-code|codex|cursor|vscode|gemini] [--scope project|user]` prints the registration for this installation, with the absolute path of its `proofmesh.mjs` (#889, FR9554 to FR9560). Each client reads its own file in its own shape:

| Client | Project file | User file (`--scope user`) | Entry |
|---|---|---|---|
| `claude-code` (default) | `.mcp.json` | `~/.claude.json` | `mcpServers.proofmesh` |
| `cursor` | `.cursor/mcp.json` | `~/.cursor/mcp.json` | `mcpServers.proofmesh` |
| `vscode` (Copilot agent mode) | `.vscode/mcp.json` | the user profile's `mcp.json` (macOS `~/Library/Application Support/Code/User/mcp.json`, Linux `~/.config/Code/User/mcp.json`, Windows `%APPDATA%\Code\User\mcp.json`) | `servers.proofmesh` with `type: "stdio"`; the key is `servers`, not `mcpServers` |
| `gemini` | `.gemini/settings.json` | `~/.gemini/settings.json` | `mcpServers.proofmesh` |
| `codex` | `.codex/config.toml` | `~/.codex/config.toml` | `[mcp_servers.proofmesh]` |

It writes only when asked: `--write` adds the entry to the client's project file under the current directory (`--write <file>` names the file, whose name must be the client's), creating its folder and keeping every other server, setting and comment in it; running it again changes nothing. A user-level file is printed, never edited. A file that is not a JSON object (a Codex file with a malformed table header) is refused and left as it was; a Codex file is checked by its table headers, not parsed as TOML. `packages/proofmesh-plugin/` is the Claude Code plugin: a skill that sends agents to Proofmesh before searching by hand, and the MCP registration.

## Evaluation harness (A12)

`pnpm eval -- sessions <set.json> --repo <dir> --data-dir <dir> --out <dir> [--model M] [--budget-usd N]` runs one headless Claude Code session (`claude -p`, streamed output) per question in each of two conditions, in `<repo>`: with Read, Grep, Glob and the Proofmesh MCP tools over `<data-dir>`, and with Read, Grep and Glob only. With `--with-skill`, the first condition also gets the plugin's skill appended to its system prompt, as installing the plugin would give it; without it, an agent offered the tools on a small repository may never call them. Both conditions read no user-level settings, so no personal plugins or hooks run, take MCP servers only from the command line, and keep no session. Each session's own result supplies the answer, turns, tokens (input, cache and output) and the cost Claude Code reports; the stream supplies each tool call by name. The run writes `with.json`, `without.json` and `method.json` (agent version, model, times, isolation, correctness rule) to `<out>`, then scores them.

`pnpm eval -- <set.json> <with.json> <without.json>` scores two recorded sessions again, or sessions recorded some other way. A question is correct when every expected fact, or one of a fact's listed alternatives, appears in the answer, ignoring case: a proxy a reader can check by hand, not a judgment. The report holds only what the sessions recorded.

`bench/eval/samples/ts-invoicing-golden.json` is a public golden set for `fixtures/ts-invoicing`, written by hand from its source; measured runs on it are in `bench/results/eval-ts-invoicing-*`. A private set about a large private repository lives in the gitignored `eval/results/`. On a subscription sign-in, the reported cost is what the same tokens would cost on the API, not a charge.

## Indexing the dependencies and services an index found (#623; FR5000 to FR5005)

The first index of a repository prints the top three source repositories of what it depends on, and `proofmesh deps suggest <repository> [--org ORG] [--limit N] [--json]` prints the whole list. Nothing is fetched to build it: a package's repository is read from files already on disk, and each row names the file it came from.

- npm: `repository` in `node_modules/<name>/package.json`, found from the manifest's directory up to the repository root.
- NuGet: `repository`, then `projectUrl`, in the package's `.nuspec` in the NuGet cache (`NUGET_PACKAGES`, else `~/.nuget/packages`).
- Go: a module path under `github.com/<owner>/<repo>`, cited at the `go.mod` that requires it.
- Cargo: `repository` in the crate's `Cargo.toml` under `$CARGO_HOME/registry/src`.
- PyPI: `Project-URL`, then `Home-page`, in the `METADATA` of the package's `.dist-info` in the repository's `.venv`, `venv` or `env` site-packages.
- Maven: `<scm>` in the pom in `~/.m2/repository`.

A package whose metadata is not on disk (nothing installed or cached) or does not name a GitHub repository is left out. A service that `calls_service` boundaries reach, or a channel it publishes to that a service in the map names, and that no repository of the workspace is, resolves through the service identity map (`.proofmesh/services.yaml`) when it lists `owner/name` as the service's `repository`, and otherwise to `github.com/<org>/<name>` for the org in `--org`, `PROOFMESH_ORG` or the repository's origin remote; that row is marked `inferred` because only the name supports it. A service with neither a map entry nor an org is not guessed.

Candidates are ranked by the sites that reach them: a service's call sites, a package's import sites (npm and Go) or its declarations. Each line reads `12 call sites reach acme-orders (github.com/acme/orders)`, followed by its reaches and the commands to accept or decline it. `proofmesh deps decline <repository> <owner/repo>` remembers a refusal in `deps-declined.json` in the data directory, so it is not suggested again.

```sh
proofmesh deps add acme/orders --from shop --into ~/src
```

`deps add` is the only command that clones. It runs `gh repo clone` with your own `gh` and git credentials (Proofmesh stores none, so a private repository needs you signed in), registers the clone, indexes it, adds it to the workspace of `--from` (or `--workspace`; the repository's own name when it has none, and an error when it is in several) and seals the workspace's link file again. `proofmesh index` and the plugin only print suggestions.

## Checking architecture rules

Put a rules file at `.proofmesh/boundaries.yaml` in the repository, or register a copy with `proofmesh repo boundaries <repository> <file>`. Registration accepts JSON or YAML (up to 1 MiB). Omit the file argument to print the effective rules. Use `--clear` to remove the registered copy and use the repository file again.

```yaml
schema_version: "0.1"
areas:
  domain: src/domain/**
  storage: src/storage/**
  api: { modules: [public-api] }
rules:
  - { name: domain-storage, from: domain, deny: [storage] }
  - { name: feature-siblings, from: "features/*", deny_siblings: true }
  - { name: orm, only: [api], may_use: "package:typeorm" }
```

An area accepts one repository-relative path glob, an array of globs or an object with `paths` and `modules`. A module selector matches the name or stable key of a recorded build project. Globs support `*` and `?` within a path component and `**` as a whole component. For sibling rules, the first whole-component `*` identifies the sibling. Each file may belong to one area. A matching `deny` prohibits the target areas. `allow_only` prohibits every target outside the listed areas. Any matching prohibition reports a violation. Rules skip generated code and, by default, tests. Add `include_tests: true` or `ignore_type_only: true` to an individual rule.

```sh
proofmesh check my-repo
proofmesh check my-repo --since origin/main --observed-only --json
proofmesh check my-repo --write-baseline architecture-baseline.json
proofmesh check my-repo --baseline architecture-baseline.json
```

The exit status is 0 for a clean check or a successful baseline write, 1 for new violations and 2 for a check error, including missing rules. Baselines identify a violation by rule name, both endpoint keys and relationship type. A line move preserves that identity. Checks report fixed baseline entries alongside new violations. Use explicit rule names to keep those identities stable when reordering rules.

The check uses recorded relationships with evidence. An external import may name a package directly or by subpath. For an unresolved literal TypeScript import, adapter 0.2.19 also records its specifier. A matching dependency declared by its owning build project supplies an inferred package edge for this check. Dynamic imports without a known target cannot prove a violation.

## Exporting entities for an organisational knowledge graph

```sh
proofmesh export my-repo --format entities --workspace shop --out entities-1.jsonl
proofmesh export my-repo --format entities --workspace shop --since entities-1.jsonl --out entities-2.jsonl
proofmesh export my-repo --format utopia --since entities-1.jsonl --out utopia-2.jsonl
```

These commands export counts only until an allowlist says more (see Redaction below); the examples in this section describe what leaves once names and paths are allowed, for instance with `--include-names`.

A knowledge graph that holds services, owners and decisions can link to implementation facts instead of copying them. `--format entities` writes JSON Lines: a header (snapshot, commit, commit time, link file, and what it was cut since) and one record per top-level entity: the repository, its areas (the first two directories), endpoints, channels, tables, env vars and deploy workloads. With `--workspace NAME`, each resolved cross-repository link (HTTP route and messaging matches among them) from the workspace's latest link file that touches the repository is a `link` record whose `from` and `to` are entity keys. Keys are `<kind>:<repository name>:<name>` and stay the same across snapshots. Every record carries its snapshot, commit, commit time (from `git show`, null when the commit is unknown) and a content digest, so a bitemporal graph can record the commit time as valid time and the time it loads the file as learned time.

`--since` takes an earlier entities export (or a snapshot id) and writes only entities whose digest changed plus a `removed` record for each key that is gone. It recomputes the baseline from the retained snapshot, so it fails with an instruction to export in full when that snapshot has been collected. A file exported with `--since` can itself be the next baseline. Use a new output path each time; nothing is pushed anywhere.

`--format utopia` writes the same entities as bodies for the `statements` source in Utopia's open extraction contract (`external_id` is the key, `doc_time` the commit time, `e` and `s` as the contract lays them out, `deleted: true` for a removal), one per line, each to be POSTed to `/api/v1/sources/{id}/statements` by you. The mapping follows Utopia's decision 0054 and has not been run against a live Utopia. Utopia stores no type or predicate id for a statement, so entity kinds travel as the contract's kind word and the type comes from its own alignment. Modules are exported as areas, and links whose candidates are ambiguous are not exported. Follow-up: mapping onto a named Utopia ontology, and a per-symbol feed.

### Redaction: what leaves the machine

Exported entities and summary facts reveal the structure of a private repository once they sit in a shared knowledge graph, so `--format entities` and `--format utopia` export **counts only** by default: the `repository` record and the four summary facts (counts, no names or paths), with the repository called by its opaque catalog id (`repo-...`) in every key and field. Nothing else leaves: no area, endpoint, channel, table, env var, workload, service or link.

An allowlist in the exported repository's `.proofmesh/export.yaml` (`schemas/export/0.1.schema.json`, next to `practices.yaml`, `standards.yaml`, `services.yaml` and `clients.yaml`) chooses what does:

```yaml
schema_version: "0.1"
repositories: [shop-api, shop-web]   # names or ids whose names and paths may leave; "*" is all. Default: none
kinds: [endpoint, table, link]       # service, area, endpoint, channel, table, env_var, workload, link, deployment. Default: none
```

A record leaves with its name and path only when both its repository and its kind are listed; a repository that is not listed is still called by its id. A `link` needs both of its repositories listed (and `service` listed when an end is a declared service). `--include-names` is the explicit one-off alternative for a machine with no file: it allows every kind of every repository, and is refused beside a `.proofmesh/export.yaml`, which always decides. An invalid file stops the export.

A `table` record also carries `pii`, the sorted tags of its columns that `.proofmesh/pii.yaml` and the defaults assign (`email`, `personal_data`, ...; see mcp.md), and never a column name. The tags ride on the table record, so they leave only when both the repository and the `table` kind are listed (or with `--include-names`) and are otherwise withheld with it.

Every export says what it held back. The entities header has `withheld` (`kinds`: a count per kind, `repositories`: the ids of repositories whose names were not given); a utopia export adds one `withheld:<repository>` body whose statement value is the same JSON; and the command prints the total. `--since` compares against a baseline cut under the same allowlist, so a kind that is newly allowed arrives as new entities and one that is newly denied is not sent at all.

`--format graphml|csv` and `bundle export` are not filtered: they are the explicit, per-repository dumps whose purpose is the names and paths (a graph tool on this machine, evidence for a reviewer), `bundle export` already withholds source without consent, and neither feeds a shared knowledge graph by itself.

### Entity ids

An id follows the shape of a SCIP symbol (scheme, package, version, descriptor) with the version taken out, because a version in the id would change it on every commit:

| Part | In the entities export | Example |
| --- | --- | --- |
| scheme | the entity kind: `repository`, `service`, `area`, `endpoint`, `channel`, `table`, `env_var`, `workload`, `summary`, `link` | `endpoint` |
| package | the repository name; a declared service and its workloads use the service's canonical id (`service:<namespace>/<name>`, #590) | `shop-api` |
| version | not in the id: the record's `snapshot`, `commit` and `commit_time`, and its `digest` | |
| descriptor | the entity's name as the snapshot records it: a route (`GET users/{id}`), a channel, a table, an env var, a workload, an area's first two directories | `GET users/{id}` |

Read an id by splitting at the first two colons; a package that is a service id contains a colon of its own (`workload:service:shop/api:web`) and a descriptor may too. The symbol-level key (`stable_key`, #7) is a different id for a declaration inside a file; this export carries top-level entities only.

An id is built from names alone, so it is the same on every export of one commit and across re-indexes of it, and an entity that did not change keeps its id and digest across commits. It changes only when its name does.

With `--since`, an entity whose name changed is a new key and the old key is `removed`. The export links them when `compare_snapshots` would pair the two (same kind, one removed and one added, same normalised content, a different name or place): the new record has `renamed_from` (the old key) and the old key's `removed` record has `renamed_to` (the new key); in `--format utopia` the new body carries `renamed_from` among its qualifiers. A reader moves what it hung on the old id to the new one. What pairs: an area whose files (at least two) are all unchanged under a new name, and an endpoint, channel, table, env var or workload whose declaration is unchanged apart from its name and is at least 10 tokens long. Not paired, and left as a removal and an addition: an edited file in a renamed directory, a route whose path literal changed (it is part of the declaration's text), a declaration shorter than 10 tokens, and a name that has several candidates. A full export names no rename, since it has no earlier side. Links (`link:...`) and summaries are not followed through a rename.

### Summary facts

The entities export also carries four summary facts per repository, so a knowledge graph answers "how many endpoints does this service expose" in one hop: `summary:<repository>:endpoints_exposed`, `tables`, `channels_published` and `channels_consumed`. A repository whose service map (`observations.md`, read from its snapshot) declares services, with the `service` kind in the allowlist, has one set per declared service instead, `summary:<service id>:<practice>` with `fact.service`: each counts the files under the service's `path` (a channel by the file of its publishing or consuming site), and its `environments` are those of the deploy events imported for that service. In utopia the service is the statement's subject. Without the `service` kind a service id would leave as a name, so the repository has the one set for the whole of it. Each has a `fact` with its `value`, a `fact_id` (a hash of repository, practice, commit, definition hash and tool version), the `definition_hash` (of the query that computes it), the `tool_version`, and `evidence`, a ProofMesh tool call (find_symbols over the snapshot) that lists what was counted. The record's `valid_from` is the commit time.

Practice adoption (#595) adds two facts per practice, `<practice>_sites` and `<practice>_covered` (`circuit_breaker_covered`, `retry_sites`, and so on; the repository's own `.proofmesh/practices.yaml` overrides a starter of the same name), counted as `find_practice` counts them (test code left out), and each carries `detector_version` (in utopia a qualifier), which is also part of its `fact_id`: a new detector version makes new ids, so adoption numbers from two detectors are never read as one series. Their `definition_hash` is that of the practice definition.

A new commit, a changed definition or a new tool version makes a new `fact_id`. With `--since`, the export then writes a `closed` record for the prior fact (`valid_to` = the new commit time, `superseded_by`) and the new fact with `supersedes`; in `--format utopia` the same appears as `supersedes` among the statement's qualifiers. A re-index of the same commit sends nothing. Facts are never recomputed against a newer tree: the header has `head_commit` (the checked-out commit) and `stale`, true when it is past the snapshot's commit, and a reader that knows a service's deployed commit compares it with each fact's `commit`. With deployment events imported (`observe import-deploys`, `observations.md`), each fact also carries `environments`: per service and environment, `valid_from` (the deploy of its commit) and `valid_to` (the next deploy of another commit, null while live), `[]` for a commit never deployed and `null` when no deploys are imported. They leave only under the `deployment` kind of the allowlist below, and are otherwise counted in `withheld`.

Not yet: practice coverage (waits on #584), conformance status (waits on #585), and tables split into read and written (the graph does not record the direction). Without a baseline (a full export), `supersedes` is null and the reader closes the prior fact by its key. An uncommitted change keeps the commit, so its facts replace the earlier ones without a `closed` record.
