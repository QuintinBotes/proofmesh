import { describe, expect, it } from 'vitest'
import { indexedRepo, rows, symbolId, tool, withSnapshot } from './helpers.js'

describe('#994 Rust impls', () => {
  it('FR10350 FR10351 FR10352 an impl of a trait named through a nested use group binds, and implements says macro-generated impls are not read', async () => {
    const { dataDir } = await indexedRepo({
      'Cargo.toml': '[package]\nname = "syn"\nversion = "0.1.0"\n',
      'src/lib.rs': 'pub mod ast;\n',
      'src/ast.rs': 'mod generated;\npub trait HasName { fn name(&self) {} }\n',
      'src/ast/generated.rs': 'use crate::{ast::{self, HasName as _}, other::{x, y::{z}}};\nimpl ast::HasName for Fn {}\npub struct Fn;\n',
    })
    withSnapshot(dataDir, (db) => {
      const impl = rows(db, 'implements').find((r) => r.path === 'src/ast/generated.rs')!
      expect([impl.resolution, impl.candidates]).toEqual(['candidate', ['src/ast:HasName@src/ast.rs']])
    })
    const r = tool(dataDir, 'get_relationships', { subject_id: symbolId(dataDir, 'src/ast:HasName'), direction: 'in', types: ['implements'] })
    expect(r.limitations).toContain('Impls of this trait that a macro_rules! invocation generates are not read, so the implementers listed may be incomplete.')
  }, 240000)
})
