// #509: a class named only in a string annotation or a typing.cast type is used.
import { expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

it('a class used in typing.cast("X", ...) or a string annotation is not reported unused', async () => {
  const { dataDir } = await indexedRepo({
    'app/__init__.py': '',
    'app/proto.py': ['from typing import Protocol', 'class PushFn(Protocol):', '    def __call__(self, x: int) -> int: ...', '', 'class Held: ...', 'class Orphan: ...', ''].join('\n'),
    'app/user.py': ['from typing import cast', 'from app.proto import PushFn, Held', '', 'def run(f: object) -> int:', '    g = cast("PushFn", f)', '    return g(1)', '', 'def keep(h: "Held") -> None: ...', ''].join('\n'),
  })
  const rows: Array<{ name: string; group: string }> = []
  JSON.stringify(tool(dataDir, 'find_unused', { kinds: ['class'] }).data, (_, v) => { if (v && typeof v === 'object' && 'group' in v && 'name' in v) rows.push(v); return v })
  expect(rows.map((r) => `${r.name} ${r.group}`)).toEqual(['Orphan unused'])
}, 120000)
