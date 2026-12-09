# Troubleshooting (#892; FR9710 to FR9714)

What an error code, a census reason or a build message means, and the command that fixes it. A test (`packages/proofmesh/test/troubleshooting-892.test.ts`) fails when a code or reason the source can emit is missing from this page. Start with `proofmesh status`: it lists the adapters that can run, why the others cannot, the language census and whether the snapshot matches the working tree.

## Error codes

Every tool and CLI failure carries one of these codes and a message. `details` names the cause where there is one.

| Code | Cause | Fix |
| --- | --- | --- |
| `INVALID_ARGUMENT` | A tool input failed its schema, a path points outside the registered root, or several repositories are registered and no `repository_id` was given. | Read the message: it names the field. For `repository_id is required`, call `list_repositories` and pass the id. |
| `UNAUTHORIZED` | The Observatory or HTTP session is unknown, used or expired (a launch token works once). | Run `proofmesh view` again and open the new URL. |
| `SCOPE_DENIED` | The request came from an unexpected Host or origin, or asked for something this data directory has not enabled, such as verification execution. | Open the Observatory from the URL `proofmesh view` printed. For execution, a person runs `proofmesh verification enable`. |
| `NOT_FOUND` | The id, route, verification or Galaxy artefact does not exist. | Check the id; list with `list_snapshots` or `get_verification`. A Galaxy for a snapshot is built by `proofmesh index`. |
| `SNAPSHOT_UNAVAILABLE` | The snapshot is not published, is missing from the data directory (`details.detail` is `missing` or `not_published`), or fails its recorded digest (`digest_mismatch`). | Run `proofmesh index <repository>` to publish a new one. For `digest_mismatch`, restore the data directory from a backup or delete the snapshot and index again. |
| `STALE_INPUT` | A supplied hash or snapshot differs from the sealed one, or the working tree moved on and an index is already running. | Read the evidence again and retry. When the message names an index job or owner, wait for it to publish. |
| `UNSTABLE_WORKTREE` | Files changed while the index was reading them (`file_vanished`, `changed_during_capture`). | Retry when nothing is editing the tree; `proofmesh index` again. |
| `EVIDENCE_UNAVAILABLE` | The captured content of a file is missing from the evidence store. | Index the repository again; a restore that lost `objects/` has the same effect. |
| `INTEGRITY_FAILURE` | A captured file has an invalid repository-relative path, or evidence fails its hash. | Do not trust the answer; index again, and report it if it repeats. |
| `BUDGET_EXCEEDED` | A deadline (`timeout_ms`), the index host's heap or an adapter's memory budget was passed. | Raise the limit named in the message: `PROOFMESH_HOST_MEMORY_MB` for the host, `proofmesh repo config <repository> --adapter <id> --memory-mb <n>` for an adapter (see [operations.md](operations.md#adapter-memory-budgets)), or a larger `timeout_ms`. |
| `ADAPTER_UNSUPPORTED` | The adapter cannot do what was asked, for example complete an edited project. | Index the repository again; the message says which adapter and what it could not do. |
| `TRUST_REQUIRED` | The work needs a trust grant, or an installed extension or adapter is missing or changed since it was added. | Grant it with `proofmesh repo trust <repository> --build-evaluation`, or review the extension and add it again with `proofmesh extension add`. |
| `DEPENDENCY_UNAVAILABLE` | A program the work needs is not there: the syntax adapter, Docker for `--container`, or the embeddings model. | Install it or leave the option off. For the adapter, rebuild with `pnpm build`. |
| `APPROVAL_REQUIRED` | A step needs a person's approval first. | Approve it in the terminal; an agent cannot approve its own work. |
| `APPROVAL_INVALID` | A verification was not prepared, has expired, changed after approval, or its working directory leaves the disposable workspace. | Call `prepare_verification` again and approve the new one. |
| `CANCELLED` | The editor or caller cancelled the request, or a wait for the index lock was cancelled. | Ask again. |
| `INDEX_IN_PROGRESS` | Another process is indexing the repository, or a gc is running. | Wait for the pid in the message to finish, then index again. |
| `BUSY` | A database stayed locked after retries, or an edit is still being indexed on this connection. | Retry in a moment; wait for `apply_edit` to return before querying its revision. |
| `INTERNAL_ERROR` | An unexpected failure, or an index that did not finish. | `proofmesh index` again; if it repeats, report the message in an issue. |

## Language census reasons and fallbacks

`proofmesh status` and `get_overview` list, per language, the weakest tier any file reached and the `reason` it stopped there, with a remedy. A file whose precise adapter could not read it is read by the syntax tier instead and recorded in the snapshot's `fallbacks`.

| Reason | Meaning | Fix |
| --- | --- | --- |
| `adapter_unavailable:<id>` | The adapter for the language is not built or its entry file is missing. | Install the SDK and build it: `dotnet build adapters/csharp -c Release` for C#, or `pnpm build`. If `PROOFMESH_CS_ADAPTER` is set, correct the path or unset it. |
| `adapter_failed:<id>[:<detail>]` | The adapter failed on these files, so the syntax tier read them. The detail is `not_in_any_project` (see below), `memory_budget` or the adapter's own word. | Read `fallbacks` in the job result. Fix the project, or raise the memory budget for `memory_budget`. |
| `adapter_changed:<id>` | An adapter you added changed after it was added. | `proofmesh adapter check <id> --fixture <dir>`, then add it again. |
| `scip_stale:<index>` | The named SCIP index no longer matches the files. | Produce it again and run `proofmesh scip add <repository> <index.scip> --name <index>`. |
| `scip_revoked:<index>:<grant>` | The indexer ran under a build-evaluation grant that was revoked, so the index is not read. | `proofmesh repo trust <repository> --build-evaluation`, then `proofmesh scip run <repository>`. |
| `no_precise_tier` | Only the syntax tier reads this language here. | Name a SCIP index (`proofmesh scip add`) or add an adapter (`proofmesh adapter add`). |
| `no_grammar` | Nothing reads this language at all. | `proofmesh adapter add <entry> --id <id> --extension <.ext>=<language>`. |
| `not_in_any_project` | A C# file belongs to no project the adapter loaded (no `.csproj` includes it), so the syntax tier read it. | Add the file to a project, or exclude it. |
| `memory_budget` | A single file passed the adapter's memory budget on its own. | `proofmesh repo config <repository> --adapter <id> --memory-mb <n>`. |
| `adapter_failure` | A file failed in its adapter with no detail. | Read the job result's diagnostics. |
| `not_code` | The file is data or prose, which has no tier to reach. | Nothing to do. |
| `unknown_language` | No adapter or grammar knows the file's extension. | Add an extension mapping with `proofmesh adapter add`, or ignore it. |
| `binary` | The file is binary. | Nothing to do. |
| `excluded` | Every file of the language is excluded (`.gitignore`, `symlink_not_followed`, `git_timeout`, `git_output_too_large`). | Change the exclusion, or for `git_timeout` retry on a quieter machine. |
| `row_cap` | The census row cap was reached; the remaining languages are summed in one row. | Read the totals; nothing is lost. |

### Python and Pyright

| Reason | Meaning | Fix |
| --- | --- | --- |
| `pyright_off` | `PROOFMESH_PYRIGHT=off`: no Pyright, so calls are not resolved. | Unset it to resolve calls. |
| `pyright_timeout` | Pyright did not answer a request in time. | Index again on a quieter machine, or lower `PROOFMESH_PYRIGHT_SERVERS`. |
| `pyright_died` | A Pyright server exited. The adapter restarts it. | Look for memory pressure; lower `PROOFMESH_PYRIGHT_SERVERS`. |
| `pyright_stalled` | A Pyright server was alive but silent and was killed. | As `pyright_died`. |
| `pyright_restarted` | A server died or stalled and was restarted, and its pending requests were lost. | Index again; frequent restarts mean too little memory. |
| `pyright_servers` | The number of Pyright servers, set by `PROOFMESH_PYRIGHT_SERVERS`. | Set it lower on a small machine. |
| `pyright_concurrency` | How many files one server analyses at once. | Lower it when `pyright_died` repeats. |
| `pyright_unannotated` | `PROOFMESH_PYRIGHT_UNANNOTATED=off` skips unannotated function bodies. | Set it to `on` for more resolution at more time. |

## "snapshot built whole: <reason>"

`proofmesh index` patches the repository's newest snapshot when only a few files changed. When it cannot, it builds the snapshot whole and prints one line: `snapshot built whole: <reason>`. A whole build is correct and only slower; the reason says what blocked the patch. A C# body edit that adds or changes an Entity Framework site patches (#955); one that changes any other workspace fact of the adapter (a registration's lifetime, an endpoint's route, a table mapping) builds whole.

| Reason | Meaning |
| --- | --- |
| `an interrupted index is resumed` | An earlier index stopped part way and is finished, not patched. |
| `an earlier index of these inputs failed` | The previous attempt failed; this one starts clean. |
| `the installed dependencies changed` | A package changed, so every file's resolution may differ. |
| `no earlier snapshot is kept whole` | There is nothing to patch from, or it was collected. The next index patches. |
| `the newest snapshot was imported` | A snapshot built elsewhere is the newest; index once locally. |
| `the newest snapshot has no patch record` | It was sealed before patching existed. The next index patches. |
| `the patch was given up` | A patch hit a case it cannot write exactly, so it was stopped. |
| `its identity differs in <keys>` | The configuration, an adapter or the file set changed; a new identity is built whole. |
| `its format version differs` | Proofmesh was upgraded. |
| `it records <key>` / `it records fallbacks` | The base was partial or had fallbacks it cannot reproduce. |
| `the files differ: in another order` / `the files differ: <n> added, <n> removed` | The file set changed in a way no patching adapter covers. |
| `a doc changed` / `an environment file changed` | Documentation links or environment variables are rebuilt whole. |
| `<adapter> analyses <path> again` | An adapter that does not patch has to read the file. |
| `<path> fell back and its inputs changed` | A file that fell back to the syntax tier changed. |
| `<path> is no longer captured` / `<path> was not indexed` / `<path> changed` | A file's capture or content changed outside the patch. |
| `no file is analysed again` | Nothing changed that an adapter must read. |
| `the syntax tier and another adapter both analyse files again` | A patch covers one adapter at a time. |
| `adapter <id> failed <path>` / `adapter <id> failed on a batch` | An adapter failed during the patch. |
| `the workspace facts of <id> changed` | A project or workspace file changed. |
| `evidence is left with a path that no longer has its bytes` / `a rewritten file shares its evidence with another path` | Two paths share bytes. |
| `a re-analysed file moves a symbol` / `a new symbol takes the id of another row` | A symbol's id changed. |
| `csharp compilation inputs changed for <path>: <file> changed what other files read of it (unit <unit>)` | An edit to `<file>` changed what other files of its project can read of it, so the files that see it are read again. Markup a Razor view's generated C# leaves out is not such a change, and neither is an edit to a file other files name only by its declarations' names: the files that write those names are analysed again and the snapshot is patched. |
| `csharp facts are missing for <path>` | The cached facts for the file are gone, so the snapshot is built whole. |
| `<n> of <m> files are analysed again, more than the 10% a patch writes faster than a whole build` | So many files changed or depend on a change that a whole build, which reads every other file's facts from the cache, is faster than patching them in. Nothing needs fixing. |
| `the files differ: <path> is added and no patching adapter analyses it` | A new file no patching adapter reads. |
| `relationships outside the by-site syntax files changed` / `a by-site file changed its module or has symbols from another pass` | A Go, Java, Kotlin, PHP or Ruby edit reached beyond the syntax tier's own files. |
| `a by-site file has out of order full-text rows` / `a by-site file cannot keep its symbol rows in order` / `an added by-site file has no free rows where a clean index writes it` | The patched Go, Java, Kotlin, PHP or Ruby rows would not match a clean index's order. |
| `the disambiguated keys are not in file order` / `a removed symbol has out of order full-text rows` / `an added file has no row to be placed by` | The patched rows would not match a clean index's order. |
| `evidence of <extractor> is shared between paths` | Two paths share bytes, so their evidence cannot be rewritten alone. |
| `an adapter did not analyse every file` | An adapter returned fewer files than it was given. |
| `another file declares a re-analysed symbol for navigation` / `a re-analysed file uses a declaration no file used` / `a row still cites a removed file` | A cross-file reference changed in a way a patch cannot copy. |

These are not errors. If one repeats on every index, run `proofmesh index <repository> --timings` and report the reason in an issue.

## Install failures

| Symptom | Fix |
| --- | --- |
| `proofmesh: command not found`, or the plugin's MCP server does not start | The plugin registers the server but does not install the CLI. Install it from a clone (README, Install): `pnpm install --frozen-lockfile && pnpm build`, then put `packages/proofmesh/bin` on `PATH`. |
| Node errors such as `SyntaxError`, or "requires Node" | Proofmesh needs Node.js 22.14 or later (`node --version`); Node 22.13 crashes when it opens a database (a segmentation fault, exit 139). |
| `pnpm: command not found`, or the wrong pnpm | Run `corepack enable`; the repository pins pnpm 10. |
| `ERR_PNPM_OUTDATED_LOCKFILE` | Use `pnpm install --frozen-lockfile` from a clean checkout. |
| `dotnet: command not found`, or `adapter_unavailable:csharp` | C# precise analysis needs the .NET 10 SDK. Install it, then `dotnet build adapters/csharp -c Release`. Without it, the syntax tier reads C#. |
| `PROOFMESH_CS_ADAPTER` names a missing file | Correct the path or unset the variable. |
| MCP server starts and the snapshot is empty or stale | Run `proofmesh repo add <path>` then `proofmesh index <path>`; `proofmesh status` shows whether the snapshot matches the working tree. |
