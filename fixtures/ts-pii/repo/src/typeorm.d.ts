// A stand-in for the typeorm package, which is not installed: just the shapes the fixture uses.
declare module 'typeorm' {
  export function Entity(name?: string): (target: unknown) => void
  export function Column(): (target: object, key: string) => void
  export function PrimaryGeneratedColumn(): (target: object, key: string) => void
  export class Repository<T> {
    findOneBy(where: Partial<T>): Promise<T | null>
  }
}
