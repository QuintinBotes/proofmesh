# Vendored packages

`tree-sitter-prisma-1.6.0.tgz` is the npm package `tree-sitter-prisma@1.6.0`
(integrity `sha512-w3rnsmW+XVVvLeIykMCU0Tevbg23s6xa8wiSrLw+WUTbIBBS47Ds4W9rX0yzPXXFRaOwFPAFooqdv8BQUQxTBA==`)
repacked with one file removed: `.vscode/settings.json` (`{"editor.formatOnSave": false}`).

Sandboxes that refuse writes to any `.vscode` folder (Claude Code's and Orbit's
sandbox runtime) cannot install the published package, so `pnpm install` fails
there. Nothing else changed: `build.mjs` reads only the package's `package.json`
and `LICENSE`, and the Prisma grammar is the committed `grammars/prisma.wasm`,
checked by hash against `grammars/built.json`.

To upgrade: `npm pack tree-sitter-prisma@<version>`, check its integrity against
the registry, extract it, delete `package/.vscode`, run
`npm pack <dir> --ignore-scripts`, and replace the tarball here.

`tree-sitter-dart-1.0.0-0038280.tgz` is the source of
`UserNobody14/tree-sitter-dart` at commit
`0038280b774b65c1b89ba7fec50624d8baed9fe1` (18 Oct 2026), which parses Dart 3.
The only npm release (`1.0.0`, Feb 2023) predates Dart 3, so files using class
modifiers, records, patterns or enums with members reported syntax `partial`.
The tarball holds `grammar.js`, `src/`, `queries/` (without `test.scm`),
`LICENSE` and a `package.json` with its install script, dependencies and
bindings removed and its version set to `1.0.0-0038280`. Its WebAssembly is the
committed `grammars/dart.wasm`, built by `grammars/rebuild.mjs`.

To upgrade: download the tarball of the new commit, repeat the trimming above,
replace the tarball, then run `grammars/rebuild.mjs --write`.
