# Provenance

Project-authored for Proofmesh. Apache-2.0. No third-party code. Neither `typeorm` nor `@nestjs/common` is installed: `repo/src/typeorm.d.ts` declares just the shapes the fixture uses, and the controller's decorators are recognised by the module their import names.

`repo/src/orders.service.ts` holds the static cases: `totalsByCustomer` (a `findBy` in a `for` loop) and `totalsOf` (a `findOneBy` in a `map` callback) are N+1, `list` is an unbounded `find`, `page` is bounded by `take`, and `nightlyAudit` has both patterns but no endpoint reaches it. `repo/src/report.ts` loops over a helper, so only a trace shows it. `traces.json` is an OTLP JSON trace written with a one-off script and kept as data: under the parent span of `totalsByCustomer` six sequential identical queries, under `OrderReport.build` seven, under `page` four (below the threshold of five), and under `totalsOf` five queries that overlap in time (parallel, not sequential).
