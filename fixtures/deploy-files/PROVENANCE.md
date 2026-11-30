# Provenance

Project-authored for Proofmesh. Apache-2.0. No third-party code: every file was written for this fixture, and the names (shop, api, worker) are invented. Image references (`node:22`, `python:3.12-slim`, `redis:7`, `envoyproxy/envoy:v1.31`) and the action `actions/checkout@v4` are named, never pulled or run.

A TypeScript API (`api/`, built by `tsc` from `src` to `dist`), a Python worker (`worker/`, started by `start.sh`, which `exec`s `python -m jobs.main`), two Dockerfiles (`api/Dockerfile` with a build and a runtime stage, `worker/Dockerfile`), one Compose file, two Kubernetes manifests (`deploy/api.yaml`: a Deployment, a Service, an Ingress and a ConfigMap that is skipped; `deploy/chart/templates/worker.yaml`: a Helm template), a GitHub Actions workflow, a GitLab CI file and a Makefile, for FR2240 to FR2247. `api/src/legacy.ts` is imported by nothing and named by no deploy file. The Compose file holds a database URL and the workflow a secret reference, so the test can check that values are never recorded.

`expected.json` is written by hand from these files: each symbol with its lines and signature, and each row with its type, source, target, resolution, line and rule.
