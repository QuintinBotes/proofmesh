// A stand-in for the typeorm package, which is not installed: just the shapes the fixture uses, so the types of loaded rows resolve.
declare module 'typeorm' {
  export function Entity(name?: string): (target: unknown) => void
  export function Column(): (target: object, key: string) => void
  export function PrimaryGeneratedColumn(): (target: object, key: string) => void
  export type Select<T> = { [K in keyof T]?: boolean } | Array<keyof T>
  export interface FindOptions<T> { select?: Select<T>; where?: Partial<T> }
  export interface SelectQueryBuilder<T> {
    select(columns: string | string[]): this
    addSelect(column: string): this
    where(condition: string): this
    getMany(): Promise<T[]>
    getOne(): Promise<T | null>
  }
  export class Repository<T> {
    find(options?: FindOptions<T>): Promise<T[]>
    findOne(options: FindOptions<T>): Promise<T | null>
    findOneBy(where: Partial<T>): Promise<T | null>
    update(id: number, set: Partial<T>): Promise<void>
    createQueryBuilder(alias: string): SelectQueryBuilder<T>
  }
  export class EntityManager {
    find<T>(entity: new () => T, options?: FindOptions<T>): Promise<T[]>
  }
  export class DataSource {
    manager: EntityManager
    query(sql: string): Promise<unknown>
    getRepository<T>(entity: new () => T): Repository<T>
  }
}
