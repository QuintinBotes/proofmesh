#!/usr/bin/env node
import { createRequire } from 'node:module'
// The compile cache is enabled before the bundle is loaded, so the first process compiles nothing a later one has compiled (#625).
// The cache only saves time, so a build without it (a linked clone pulled but not rebuilt) still starts (FR10185).
try {
  const { startCompileCache } = await import('../dist/compile-cache.mjs')
  startCompileCache(createRequire(import.meta.url)('../package.json').version)
} catch { /* run uncached */ }
const { main } = await import('../dist/cli.mjs')
process.exitCode = await main(process.argv.slice(2))
