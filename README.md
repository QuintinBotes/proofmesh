# Proofmesh

A local code graph for coding agents. Proofmesh indexes your repositories on your machine and records every symbol and relationship with the file and line that proves it. Agents query the graph over MCP; people browse it in Observatory. It hosts no model, calls no network service, and runs no repository code unless you allow it.

**Status: preview.** Every language is experimental: none yet meets the measured bar in `docs/proofmesh/languages.md`. Builds are slower than lighter tools, and very large monorepos take a long time to index.

## What it answers

- **Who calls what:** through interfaces, dependency injection and overrides, with every unresolved call site counted.
- **What a change affects:** dependents several levels up, and the tests that reach them.
- **Framework wiring:** routes, message handlers, jobs, feature flags, database tables, environment variables, Dockerfiles, Kubernetes, Terraform, Pulumi and CI.
- **Across repositories:** register repositories in a workspace, and calls, shared packages, HTTP endpoints and message channels are linked between them.
- **Runtime:** import OTLP traces and database query logs to see which static paths actually run in production.
- **Claims:** check "this is unused" or "nothing calls this" against the graph before asserting it.

Each answer names its snapshot's commit and says what it could not see. Use text search for string literals, configuration values and files in languages Proofmesh does not read.

**Languages.** Precise tier (compiler-backed): TypeScript/JavaScript (with React, Vue and Svelte), C# and Python. Syntax tier (Tree-sitter): Go, Java, Kotlin, Rust, Ruby, PHP, C/C++, Objective-C, Dart, Elixir, Lua and Zig. It can also import SCIP indexes. Per-language results are in `docs/proofmesh/languages.md`.

## Install

Proofmesh runs on macOS and Linux (CI runs on Linux). Windows is not supported for now: it is untested, and the index host relies on POSIX process groups and `ps` for memory sampling (#890). You need Node.js 22.14+ and pnpm 10. For the C# precise tier you also need the .NET 10 SDK. The CLI is not on a package registry yet, so install it from a clone:

```sh
git clone https://github.com/QuintinBotes/proofmesh && cd proofmesh
corepack enable                                  # provides pnpm
pnpm install --frozen-lockfile && pnpm build     # builds the C# adapter too when dotnet is on PATH
cd packages/proofmesh && npm link && cd ../..    # puts `proofmesh` on PATH
```

Without `dotnet`, C# is read by the syntax tier. `proofmesh status` lists which adapters can run and why the others can't.

## Use it

```sh
proofmesh init
proofmesh repo add ~/code/my-repo
proofmesh index ~/code/my-repo
proofmesh view                                   # opens Observatory
```

**Claude Code plugin** (recommended): it adds the MCP server, skills, `/proofmesh:*` commands and a hook that re-indexes after edits.

```sh
claude plugin marketplace add QuintinBotes/claude-plugins
claude plugin install proofmesh@quintinbotes
```

Or register only the MCP server, from inside the repository: `claude mcp add -s project proofmesh -- proofmesh mcp`.

**Observatory** has a Terrain map of the code clustered by area, a Diff view showing what a change between two commits reaches, and graph, claims and dependency views. Press `⌘K`/`Ctrl+K` or `/` for the command palette, and `?` for keys.

## Update

```sh
git pull && node scripts/update.mjs    # install, build, and rebuild the C# adapter
proofmesh index <repository>           # re-index each repository (proofmesh repo list)
```

## More

- `docs/proofmesh/`: architecture, MCP tools (`mcp.md`), languages, operations (`operations.md`), observations, adapter authoring, release process
- `docs/proofmesh/troubleshooting.md`: what an error code, a census reason or a build failure means, and the command that fixes it
- `packages/proofmesh-plugin/README.md`: the Claude Code plugin
- CONTRIBUTING.md, SECURITY.md, ROADMAP.md
- License: Apache-2.0 (LICENSE, NOTICE, THIRD_PARTY_NOTICES.md)
