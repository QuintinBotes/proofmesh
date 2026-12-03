# Provenance

Project-authored for Proofmesh. Apache-2.0. No third-party code: every file was written for this fixture, and the names (shop, ledger, audit) and registry are invented. Images are named, never pulled or run.

Three Kubernetes manifests for FR9830 to FR9832: `k8s/ledger.yaml` (two Deployments, one in namespace `staging` and one with no namespace), `k8s/broken.yaml` (not valid YAML) and `helm/templates/deployment.yaml` (a Helm template).

`k8s/mixed.yaml` (a malformed document between two valid ones) and `k8s/anchored.yaml` (an anchor, a merge key and a tag) are for FR9834 to FR9836.
