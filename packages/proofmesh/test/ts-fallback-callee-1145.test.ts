import { describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot } from './helpers.js'

const files = {
  'defaults.ts': 'export function defaultDeps(input: { n: number }): number { return input.n }\n',
  'runner.ts': [
    "import { defaultDeps } from './defaults'",
    'export class Runner {',
    '  constructor(private o: { deps?: (input: { n: number }) => number }) {}',
    '  drive() {',
    '    const factory = this.o.deps ?? defaultDeps',
    '    return factory({ n: 1 })',
    '  }',
    '}',
    'export function waitUntilGone(opts: { now?: () => number }) {',
    '  const now = opts.now ?? Date.now',
    '  return now()',
    '}',
    'export function pick(flag: boolean, f?: (input: { n: number }) => number) {',
    '  const chosen = flag ? defaultDeps : f!',
    '  return chosen({ n: 2 })',
    '}',
    'export function either(f?: (input: { n: number }) => number) {',
    '  const run = f || defaultDeps',
    '  return run({ n: 3 })',
    '}',
    '',
  ].join('\n'),
}

/** Every local binding with its use lines, by file path. */
const bindings = (dataDir: string) => withSnapshot(dataDir, db => db.prepare(`select f.path, b.name, b.kind, group_concat(u.line) lines
  from local_binding b join file f on f.id = b.file_id left join local_use u on u.file_id = b.file_id and u.declaration_byte = b.declaration_byte
  group by b.file_id, b.declaration_byte order by f.path, b.declaration_byte`).all())

describe('FR11310, FR11311: a TypeScript callee through a fallback expression (#1145)', () => {
  it('FR11310 keeps a local holding `a ?? b`, `a || b` or `c ? a : b` and its call when an operand has a function type, whichever file the checker reads first', async () => {
    const answers = []
    for (const order of [['defaults.ts', 'runner.ts'], ['runner.ts', 'defaults.ts']]) {
      const { dataDir } = await indexedRepo({ ...files, 'tsconfig.json': JSON.stringify({ files: order }) })
      answers.push(bindings(dataDir))
    }
    expect(answers[0]).toEqual(expect.arrayContaining([
      { path: 'runner.ts', name: 'factory', kind: 'variable', lines: '6' },
      { path: 'runner.ts', name: 'now', kind: 'variable', lines: '11' },
      { path: 'runner.ts', name: 'chosen', kind: 'variable', lines: '15' },
      { path: 'runner.ts', name: 'run', kind: 'variable', lines: '19' },
    ]))
    expect(answers[1]).toEqual(answers[0])
  }, 180000)
})
