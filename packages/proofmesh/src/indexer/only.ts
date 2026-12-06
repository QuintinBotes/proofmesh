// A patch passes the files it rewrote as `only`: each fill reads those file rows, not every file of the snapshot (#625).
export const inOnly = (only: Set<string> | undefined, column = 'id'): string => (only ? ` and ${column} in (select value from json_each(?))` : '')
export const onlyArgs = (only: Set<string> | undefined): string[] => (only ? [JSON.stringify([...only])] : [])
