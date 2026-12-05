# Provenance

Project-authored for Proofmesh (#1129). Apache-2.0. No third-party code, and `@tanstack/react-router` is not installed: the rule recognises `createFileRoute`, `createLazyFileRoute`, `createRootRoute` and `createRootRouteWithContext` by the package their import names, so the fixture needs no package.

The route modules under `src/routes` cover a literal path, a `$param` segment, a bare `$` splat, an index route, a pathless `_layout` segment, a `.lazy` pair and a root route. Each exports `Route`, and nothing imports any of them.
