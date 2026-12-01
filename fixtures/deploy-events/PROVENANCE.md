Project-authored for Proofmesh, distributed under Apache-2.0. Synthetic deployment events (#592): no real service, environment or commit. `1111...` and `2222...` (forty digits each) stand for the two commits the test makes in its own repository and are replaced by their hashes when the test runs.

`deploys.json` is the `deployments` form and `deploys.csv` the CSV form of the same events: `orders` goes to `prod` at 1111... on 2026-01-01, to 2222... on 2026-01-10 and back to 1111... on 2026-01-12, and to `staging` at 2222... on 2026-01-05; `ledger` is in no service map.
