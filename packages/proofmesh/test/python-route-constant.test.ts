// #508: a FastAPI route whose path is a module constant, or another name, is an endpoint and its handler is framework-reachable.
import { expect, it } from 'vitest'
import { indexedRepo, tool, withSnapshot } from './helpers.js'

it('a route path that is a module constant resolves to the constant; an unresolvable name is still an endpoint; no handler is unused', async () => {
  const routes = [
    'from fastapi import APIRouter', 'router = APIRouter()', 'PATH = "/mint"', '',
    '@router.post("/lit")', 'async def literal_route() -> dict: return {}', '',
    '@router.post(PATH)', 'async def named_path_route() -> dict: return {}', '',
    '@router.get(settings.where)', 'async def other_route() -> dict: return {}', '',
  ]
  const { dataDir } = await indexedRepo({
    'app/routes.py': routes.join('\n'),
    'app/main.py': ['from fastapi import FastAPI', 'from app.routes import router', 'app = FastAPI()', 'app.include_router(router)', ''].join('\n'),
  })
  const endpoints = withSnapshot(dataDir, (db) => (db.prepare("select qualified_name from symbol where kind = 'endpoint' order by 1").all() as Array<{ qualified_name: string }>).map((r) => r.qualified_name))
  expect(endpoints).toEqual(['GET {settings.where}', 'POST lit', 'POST mint'])
  const rows: Array<{ name: string; group: string; by?: string }> = []
  JSON.stringify(tool(dataDir, 'find_unused', {}).data, (_, v) => { if (v && typeof v === 'object' && 'group' in v && 'name' in v) rows.push(v); return v })
  expect(rows.map((r) => `${r.name} ${r.group} ${r.by}`).sort()).toEqual(['literal_route reachable_only_by framework', 'named_path_route reachable_only_by framework', 'other_route reachable_only_by framework'])
}, 120000)
