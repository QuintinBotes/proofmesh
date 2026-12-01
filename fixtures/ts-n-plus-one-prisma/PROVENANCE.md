# Provenance

Project-authored for Proofmesh. Apache-2.0. No third-party code. Neither `@prisma/client` nor `@nestjs/common` is installed: the Prisma accessor is matched by the model name in `repo/prisma/schema.prisma` and the controller's decorators by the module their import names.

`repo/src/orders.service.ts` holds the cases for Prisma Client (#668): `totalsByCustomer` (a `findMany` in a `for` loop, bounded by `take`) and `totalsOf` (a `findUnique` in a `map` callback) are N+1, `list` is a `findMany` with no `take` (unbounded), `page` is bounded by `take`, and `nightlyAudit` has both patterns but no endpoint reaches it. The expectations in `packages/proofmesh/test/n-plus-one-orms.test.ts` are written by hand.
