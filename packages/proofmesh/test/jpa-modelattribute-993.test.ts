// #993: a JPA @Table name links the entity to its SQL table (FR10330 to FR10332) and a Spring @ModelAttribute method is called by each handler of its controller (FR10333, FR10334); FR10335 is their traceability.
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, rows, symbolId, tool, withSnapshot } from './helpers.js'

const files = {
  'pom.xml': '<project/>',
  'db/schema.sql': 'CREATE TABLE vets (id integer PRIMARY KEY, name varchar(30));\nCREATE TABLE owners (id integer PRIMARY KEY);\n',
  'src/main/java/shop/Vet.java': 'package shop;\nimport jakarta.persistence.Entity;\nimport jakarta.persistence.Table;\n\n@Entity\n@Table(name = "vets")\npublic class Vet {\n  Integer id;\n}\n',
  'src/main/java/shop/Owner.java': 'package shop;\nimport jakarta.persistence.*;\n\n@Entity\npublic class Owner {\n  Integer id;\n}\n',
  'src/main/kotlin/shop/Pet.kt': 'package shop\nimport jakarta.persistence.Entity\nimport jakarta.persistence.Table\n\n@Entity\n@Table(name = "owners")\nclass Pet(val id: Int)\n',
  'src/main/java/shop/VisitController.java': [
    'package shop;', 'import org.springframework.web.bind.annotation.*;', '', '@RestController', 'class VisitController {',
    '  @ModelAttribute', '  Pet loadPet() { return null; }', '',
    '  @GetMapping("/visits/new") String form() { return ""; }', '  @PostMapping("/visits/new") String addVisit() { return ""; }', '  String helper() { return ""; }', '}', '',
  ].join('\n'),
}

describe('FR10330 to FR10332 a JPA @Table name links the entity to its table (#993)', () => {
  let dataDir: string
  beforeAll(async () => { ({ dataDir } = await indexedRepo(files)) }, 300000)

  it('FR10330 get_table_reach lists the Java entity of @Table(name = "vets") and the Kotlin one of "owners"', () => {
    const entities = (table: string) => ((tool(dataDir, 'get_table_reach', { table }).data as unknown as { tables: Array<{ entities: Array<{ qualified_name: string }> }> }).tables.flatMap((t) => t.entities.map((e) => e.qualified_name)))
    expect(entities('vets')).toEqual(['shop.Vet'])
    expect(entities('owners')).toEqual(['shop.Pet'])
  }, 240000)

  it('FR10331 a plain @Entity names no table and stays unresolved with the naming strategy as its reason; FR10332 no table is guessed from the class name', () => {
    const maps = withSnapshot(dataDir, (db) => rows(db, 'maps_to').filter((r) => r.detail?.rule === 'jpa_table').map((r) => `${r.resolution} ${r.from} -> ${r.to}`))
    expect(maps.sort()).toEqual(['resolved shop.Pet -> owners', 'resolved shop.Vet -> vets', 'unresolved shop.Owner -> null'])
    const owner = withSnapshot(dataDir, (db) => rows(db, 'maps_to').find((r) => r.from === 'shop.Owner'))
    expect(owner?.detail?.why).toMatch(/naming strategy/)
  }, 240000)
})

describe('FR10333 and FR10334 a @ModelAttribute method is called by each handler of its controller (#993)', () => {
  it('FR10333 each mapped method calls it; FR10334 impact on it reaches both endpoints, and the unmapped helper does not call it', async () => {
    const { dataDir } = await indexedRepo(files)
    const calls = withSnapshot(dataDir, (db) => rows(db, 'calls').filter((r) => r.detail?.rule === 'spring_model_attribute').map((r) => `${r.resolution} ${r.from} -> ${r.to}`))
    expect(calls.sort()).toEqual(['resolved shop.VisitController.addVisit -> shop.VisitController.loadPet', 'resolved shop.VisitController.form -> shop.VisitController.loadPet'])
    const impact = JSON.stringify(tool(dataDir, 'analyze_impact', { subject_ids: [symbolId(dataDir, 'shop.VisitController.loadPet')], envelope: 'full' }).data)
    expect(impact).toContain('shop.VisitController.addVisit')
    expect(impact).toContain('POST visits/new')
    expect(impact).toContain('GET visits/new')
    expect(impact).not.toContain('shop.VisitController.helper')
  }, 240000)
})
