// A stand-in for the typeorm package, which is not installed: just the shapes the fixture uses.
declare module 'typeorm' {
  export function Entity(name?: string): (target: unknown) => void
  export function Column(): (target: object, key: string) => void
  export function PrimaryGeneratedColumn(): (target: object, key: string) => void
  export class Repository<T> {
    save(entity: Partial<T>): Promise<T>
    insert(entity: Partial<T>): Promise<unknown>
    update(criteria: Partial<T>, entity: Partial<T>): Promise<unknown>
    findOneBy(where: Partial<T>): Promise<T | null>
    query(sql: string, params?: unknown[]): Promise<unknown>
  }
}
