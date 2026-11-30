Project-authored for Proofmesh. Distributed under Apache-2.0.

A TypeScript package (`repo/web`, with a package-lock.json) and a Go module (`repo/svc`) that depend on made-up packages, and `osv.json`, a hand-written list of seven OSV advisories against them (#246). Every package, version and advisory id is fictitious; no real vulnerability is described. `packages/` holds stand-ins for the two npm packages the code imports, which the test installs into `repo/web/node_modules`.

| Advisory | Package | Expected class |
|---|---|---|
| PMX-2026-0001 | npm left-pad-x 1.2.3, symbol `pad` | reachable (scenario 1) |
| PMX-2026-0002 | npm color-x 2.0.0, symbol `parse` | imported_not_called (scenario 2) |
| PMX-2026-0003 | Go golang.org/x/textx v0.3.0 and example.com/yamlx v1.4.0, no symbols | package_used and package_unused (scenario 3) |
| PMX-2026-0004 | npm minimatch-x 1.0.1, brought by glob-x | transitive_only (scenario 4) |
| PMX-2026-0005 | npm left-pad-x from 2.0.0 | not_affected (scenario 5) |
| PMX-2026-0006 | Go golang.org/x/textx/language, symbol `Parse` | possibly_reachable (a call the syntax tier matches by name) |
| PMX-2026-0007 | PyPI requests-x | ecosystem_not_read |
