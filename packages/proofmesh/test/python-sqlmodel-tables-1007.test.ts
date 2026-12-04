import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, tool } from './helpers.js'

// #1007, FR10400 to FR10402 (FR10402: the entries and the changelog line): a SQLModel class declared table=True is a table, and select(Model), session.get and session.exec(select(Model)) are its accesses.
describe('FR10400 FR10401 a SQLModel table=True model', () => {
  it('is a table named by the class or __tablename__, and select(Model) and session.get(Model, id) are loads of it', async () => {
    const { dataDir } = await indexedRepo({
      'app/models.py': 'from sqlmodel import SQLModel, Field\n\nclass WidgetBase(SQLModel):\n    name: str\n\nclass Widget(WidgetBase, table=True):\n    id: int | None = Field(default=None, primary_key=True)\n\nclass Gizmo(SQLModel, table=True):\n    __tablename__ = "gizmos"\n    id: int | None = Field(default=None, primary_key=True)\n\nclass Schema(SQLModel):\n    id: int\n',
      'app/repo.py': 'from sqlmodel import Session, select\nfrom .models import Widget, Gizmo\n\nclass WidgetRepo:\n    def __init__(self, session: Session):\n        self.session = session\n    def get_widget(self, wid: int):\n        return self.session.exec(select(Widget).where(Widget.id == wid)).first()\n    def get_gizmo(self, gid: int):\n        return self.session.get(Gizmo, gid)\n',
      'app/api.py': 'from fastapi import FastAPI\nfrom .repo import WidgetRepo\n\napp = FastAPI()\n\n@app.get("/widgets/{wid}")\ndef widget(wid: int):\n    return WidgetRepo(None).get_widget(wid)\n\n@app.get("/gizmos/{gid}")\ndef gizmo(gid: int):\n    return WidgetRepo(None).get_gizmo(gid)\n',
    })
    const loads = (tool(dataDir, 'get_orm_loads', {}).data as unknown as { loads: Array<{ qualified_name: string; table: string; entity: string }> }).loads
    expect(loads.map((l) => `${l.qualified_name} ${l.table}`).sort()).toEqual(['app/repo:WidgetRepo.get_gizmo gizmos', 'app/repo:WidgetRepo.get_widget widget'])
    const tables = (t: string) => (tool(dataDir, 'get_table_reach', { table: t }).data as unknown as { tables: unknown[] }).tables.length
    expect([tables('widget'), tables('gizmos')]).toEqual([1, 1])
    expect(() => tool(dataDir, 'get_table_reach', { table: 'schema' })).toThrow(/no table named/)
  }, 180000)

  it('FR10400 the Python adapter is at least 0.3.8', () => {
    const v = /^const VERSION = '([\d.]+)'/m.exec(fs.readFileSync(path.join(ROOT, 'adapters', 'syntax', 'src', 'python.ts'), 'utf8'))![1]!.split('.').map(Number)
    expect(v[0]! * 1e6 + v[1]! * 1e3 + v[2]!).toBeGreaterThanOrEqual(3008)
  })
})
