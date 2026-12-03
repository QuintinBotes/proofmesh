# proofmesh

A local code graph for coding agents. Proofmesh indexes your repositories on your machine and records every symbol and relationship with the file and line that proves it. Agents query the graph over MCP; people browse it in Observatory.

**Preview (0.1.0).** Every language is experimental. macOS and Linux only; Windows is not supported. Node.js 22.14 or later. For the C# precise tier you also need the .NET 10 SDK; without it C# is read by the syntax tier.

```sh
npm i -g proofmesh
proofmesh init
proofmesh repo add ~/code/my-repo
proofmesh index ~/code/my-repo
proofmesh status
```

Documentation, the plugin for Claude Code and the issue tracker: https://github.com/QuintinBotes/proofmesh. Licensed under Apache-2.0.
