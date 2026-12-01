# Provenance

Project-authored for Proofmesh. Apache-2.0. No third-party code: every file was written for this fixture from the YAML constructs of #701; the names (web, db, agent) are invented.

Each file holds one construct that the YAML reader once refused as `invalid_yaml`: `.github/workflows/next-line.yml` a `run:` whose plain scalar starts on the next line, `svc/flow/compose.yaml` a multi-line flow sequence as `command:`, `svc/dash/compose.yaml` a plain scalar that starts with `-` on the next line, `.github/workflows/anchors.yml` an anchor on its own line before a list item and an alias of it, `svc/docker-compose.yaml` quoted list items under `environment:`, `svc/merge/compose.yaml` an anchor with a merge key and a folded block scalar, and `svc/multi/compose.yaml` two documents. `svc/bad/compose.yaml` is invalid YAML and is still reported. The expectations are in `packages/proofmesh/test/yaml-constructs.test.ts`.
