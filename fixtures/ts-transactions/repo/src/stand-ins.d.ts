// Stand-ins for typeorm, typeorm-transactional and @prisma/client, which are not installed: just the shapes the fixture uses.
declare module 'typeorm' {
  export class EntityManager { save(entity: object): Promise<void> }
  export class QueryRunner {
    connect(): Promise<void>
    startTransaction(): Promise<void>
    commitTransaction(): Promise<void>
    rollbackTransaction(): Promise<void>
    release(): Promise<void>
  }
  export class DataSource {
    transaction<T>(work: (manager: EntityManager) => Promise<T>): Promise<T>
    createQueryRunner(): QueryRunner
  }
}
declare module 'typeorm-transactional' {
  export function Transactional(): (target: object, key: string, descriptor: PropertyDescriptor) => void
}
declare module '@prisma/client' {
  export class PrismaClient {
    $transaction<T>(work: (tx: PrismaClient) => Promise<T>): Promise<T>
  }
}
