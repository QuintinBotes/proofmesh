import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1227: a warm C# process whose adapter files a build replaced served one more index with the old code before the host started another,
// so an adapter change cost two whole builds. It now leaves once its files change. FR11865 is the trace; FR11866 lists it with the version.
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

describe('#1227 a warm C# process leaves when its adapter files change', () => {
  it('FR11865 a rebuilt adapter beside a waiting warm process makes it exit', async () => {
    // A copy of the built adapter, so the test can change its files.
    const built = path.resolve(import.meta.dirname, '..', '..', '..', 'adapters', 'csharp', 'bin', 'Release', 'net10.0')
    const copy = tmpDir('pm-cs-rebuilt-adapter-')
    fs.cpSync(built, copy, { recursive: true })
    const env = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000', PROOFMESH_CS_ADAPTER: path.join(copy, 'Proofmesh.Adapter.CSharp.dll') }
    const repo = tmpDir('pm-cs-rebuilt-repo-')
    fs.writeFileSync(path.join(repo, 'App.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
    fs.writeFileSync(path.join(repo, 'A.cs'), 'public class A { public int F() => 1; }\n')
    const d = tmpDir('pm-cs-rebuilt-')
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    const r = cli(['--data-dir', d, 'index', repo], env)
    expect(r.status, r.stderr).toBe(0)
    const pid = Number(/"msg":"warm adapter started".*?"pid":(\d+)/.exec(r.stderr)?.[1])
    started.add(pid)
    expect(alive(pid)).toBe(true)
    // A build that changes the files the host names the process by: the .deps.json, which a running process does not read again.
    fs.appendFileSync(path.join(copy, 'Proofmesh.Adapter.CSharp.deps.json'), '\n')
    const until = Date.now() + 15_000
    while (alive(pid) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100))
    expect(alive(pid)).toBe(false)
  }, 120_000)
})
