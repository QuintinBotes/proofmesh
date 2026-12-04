import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd })

describe('#1070 status --fresh matches the index for files no adapter reads under eol=crlf', () => {
  it('FR10820 FR10821 FR10822: a fresh clone whose html checks out CRLF is current right after indexing; FR10823 is this entry and the changelog line', () => {
    const src = tmpDir('pm-crlf-'), work = path.join(tmpDir('pm-crlf-w-'), 'work'), d = tmpDir()
    git(src, 'init', '-q')
    fs.writeFileSync(path.join(src, '.gitattributes'), '*.cs eol=crlf\n*.json eol=crlf\n*.html eol=crlf\n')
    fs.mkdirSync(path.join(src, 'Templates'))
    fs.writeFileSync(path.join(src, 'Widget.cs'), 'namespace Acme { public class Widget { public int Id => 1; } }\n')
    fs.writeFileSync(path.join(src, 'Templates', 'Welcome.html'), '<!DOCTYPE html>\n<html><body>Hi</body></html>\n')
    fs.writeFileSync(path.join(src, 'Templates', 'Bye.html'), '<!DOCTYPE html>\n<html><body>Bye</body></html>\n')
    git(src, 'add', '-A'); git(src, 'commit', '-q', '-m', 'init')
    git(path.dirname(work), 'clone', '-q', src, work)
    expect(fs.readFileSync(path.join(work, 'Templates', 'Bye.html')).includes(13)).toBe(true)
    for (const args of [['init'], ['repo', 'add', work, '--name', 'x'], ['index', 'x']]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    const s = cli(['--data-dir', d, 'status', 'x', '--fresh', '--json'])
    expect(JSON.parse(s.stdout)).toMatchObject({ current: true, changed_count: 0 })
  }, 120000)
})
