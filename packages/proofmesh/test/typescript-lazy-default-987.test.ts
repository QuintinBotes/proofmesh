import { describe, expect, it } from 'vitest'
import { indexedRepo, symbolId, tool } from './helpers.js'

const refs = (dataDir: string, subject: string) => (tool(dataDir, 'get_relationships', { subject_id: symbolId(dataDir, subject), direction: 'in', types: ['references'] }).data.relationships as Array<{ other: { qualified_name: string } }>).map((x) => x.other.qualified_name)

describe('FR10230 FR10231 a literal import() is a use of the class it hands on', () => {
  it('FR10230 loadComponent: () => import(default class) and .then((m) => m.X) each reference the class from the routes', async () => {
    const { dataDir } = await indexedRepo({
      'src/auth.component.ts': 'export default class AuthComponent {}\n',
      'src/home.component.ts': 'export class HomeComponent {}\n',
      'src/app.routes.ts': "export const routes = [\n  { path: 'login', loadComponent: () => import('./auth.component') },\n  { path: 'home', loadComponent: () => import('./home.component').then((m) => m.HomeComponent) },\n]\n",
    })
    expect(refs(dataDir, 'src/auth.component:AuthComponent')).toEqual(['src/app.routes:routes'])
    expect(refs(dataDir, 'src/home.component:HomeComponent')).toEqual(['src/app.routes:routes'])
  }, 120000)
})
