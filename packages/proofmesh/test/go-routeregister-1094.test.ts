import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, rows, tool, withSnapshot } from './helpers.js'

// #1094 Grafana's RouteRegister routes are endpoints (FR10960 to FR10962); #1093 a Spring configuration class says its wiring is not read (FR10963).
// FR10964 is the traceability of both.
const API = `package api

import "example.com/shop/routing"

type HTTPServer struct{}

func (hs *HTTPServer) registerRoutes(apiRoute routing.RouteRegister) {
	apiRoute.Group("/dashboards", func(dashboardRoute routing.RouteRegister) {
		dashboardRoute.Get("/uid/:uid", authorize(), routing.Wrap(hs.GetDashboard))
	})
}

func (hs *HTTPServer) GetDashboard(c int) {}
func authorize() any { return nil }
`
const CONFIG = `package shop;
import org.springframework.context.annotation.*;
@Configuration @Import(Other.class)
public class ShopConfiguration { @Bean Other other() { return new Other(); } }
class Other { }
`

describe('#1094 RouteRegister routes', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo({ 'go.mod': 'module example.com/shop\n\ngo 1.22\n', 'api/api.go': API, 'routing/routing.go': 'package routing\ntype RouteRegister interface{}\nfunc Wrap(h any) any { return h }\n' })) }, 300000)

  it('FR10960 FR10961 a verb on a RouteRegister is an endpoint under its groups\' prefixes, and routing.Wrap(h) exposes h', () => {
    expect(withSnapshot(dataDir, (db) => rows(db, 'exposes').map((r) => `${r.from} -> ${r.to}`))).toEqual(['GET dashboards/uid/{uid} -> api/api:HTTPServer.GetDashboard'])
  }, 240000)

  it('FR10962 the note on an answer with no endpoint names C# routing only when the repository has C# files', async () => {
    const { dataDir: d } = await indexedRepo({ 'go.mod': 'module example.com/shop\n\ngo 1.22\n', 'api/api.go': API.replace('"/uid/:uid"', 'dynamic()') + 'func dynamic() string { return "" }\n' })
    const out = JSON.stringify(tool(d, 'find_entry_points', {}))
    expect(out).toContain('No endpoint was recorded')
    expect(out).not.toContain('MapControllerRoute')
  }, 300000)
})

describe('#1093 Spring configuration wiring', () => {
  it('FR10963 an answer on a class with @Configuration, @Import or @Bean says the wiring is not read', async () => {
    const { dataDir } = await indexedRepo({ 'settings.gradle': '', 'src/main/java/shop/ShopConfiguration.java': CONFIG })
    const out = JSON.stringify(tool(dataDir, 'get_relationships', { subject_id: { name: 'shop.ShopConfiguration', path: 'src/main/java/shop/ShopConfiguration.java' }, direction: 'both' }))
    expect(out).toContain('Spring configuration wiring')
  }, 300000)
})
