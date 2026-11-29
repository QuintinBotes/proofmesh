interface Options {
  version: string
  synchronize: boolean
}
export const version = "one"
export const config: Options = {
  version,
  synchronize: false,
}
export const raw = { synchronize: false }
interface Toggle { synchronize: boolean }
export const mixed: Options | Toggle = { synchronize: false }
export const quoted: Options = { version, "synchronize": true }
export const escaped: Options = { version, "synchro\u006eize": false }
interface DatabaseA extends Options { type: "a" }
interface DatabaseB extends Options { type: "b" }
export const partial: Partial<DatabaseA | DatabaseB> = { synchronize: false }
