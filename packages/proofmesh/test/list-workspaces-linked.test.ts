import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Catalog } from '../src/meshstore/catalog.js'
import { cli, tmpDir, tool } from './helpers.js'

const run = (d: string, ...args: string[]) => { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#747 a workspace says whether it can be asked for its ecosystem', () => {
  it('FR8010 list_workspaces marks a workspace linked once it has a sealed link file, and not before', () => {
    const d = tmpDir('pm-linked-')
    run(d, 'init')
    const roots = ['a', 'b'].map((n) => { const r = path.join(tmpDir('pm-linked-repo-'), n); fs.mkdirSync(r); return r })
    for (const r of roots) run(d, 'repo', 'add', r)
    run(d, 'workspace', 'add', 'draft', ...roots)
    const listed = () => (tool(d, 'list_workspaces').data as { workspaces: Array<{ name: string; linked: boolean; members: unknown[] }> }).workspaces
    expect(listed().map((w) => [w.name, w.linked, w.members.length])).toEqual([['draft', false, 2]])
    const catalog = Catalog.open(d)
    try { catalog.recordLinkFile({ id: 'link_test', workspace: 'draft', digest: 'd', members: [] }) } finally { catalog.close() }
    expect(listed().map((w) => [w.name, w.linked])).toEqual([['draft', true]])
  })
})
