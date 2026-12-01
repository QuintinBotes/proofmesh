// A stand-in for the typeorm package, which is not installed: just the shapes the fixture uses, so the types of loaded rows resolve.
declare module 'typeorm' {
  export function Entity(name?: string): (target: unknown) => void
  export function Column(): (target: object, key: string) => void
  export function PrimaryGeneratedColumn(): (target: object, key: string) => void
  export interface FindOptions<T> { where?: Partial<T>; take?: number }
  export class Repository<T> {
    find(options?: FindOptions<T>): Promise<T[]>
    findBy(where: Partial<T>): Promise<T[]>
    findOneBy(where: Partial<T>): Promise<T | null>
  }
}
