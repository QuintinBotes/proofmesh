import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, rows, symbolId, tool, withSnapshot } from './helpers.js'

// #812 and #813, from the synthetic repros of the issues. FR8730 to FR8734 are the overrides the syntax tier gives a Java and a Kotlin
// method, FR8740 and FR8741 the Kotlin class bodies on one line; FR8742 is the trace of both.
const JAVA = [
  'class A {}', 'class B {}',
  'class Repo { int select() { return 1; } int pick(int a) { return a; } static int util() { return 0; } private int hidden() { return 0; } }',
  'class Mid extends Repo { }',
  'class CityRepo extends Mid { @Override int select() { return 2; } int pick(int a) { return 3; } int pick(String s) { return 0; } static int util() { return 1; } int hidden() { return 4; } }',
  'interface Shape { void accept(A a); void accept(B b); }',
  'class Draw implements Shape { @Override public void accept(B b) { } public void accept(A a) { } }',
  'interface Box<T> { void put(T t); }', 'class Crate implements Box<String> { public void put(String s) { } }',
  'class Use { int f(Repo r) { return r.select(); } void g() { new Repo() { @Override int select() { return 9; } }; } }', '',
].join('\n')
const KT = [
  'package p', 'interface Shape { fun area(): Int }',
  'open class Repo { open fun select() = 1; open fun pick(a: Int) = a; fun run() = select() }',
  'class CityRepo : Repo(), Shape { override fun select() = 2; override fun pick(a: Int) = 3; override fun area() = 4; fun pick(a: String) = 1; fun other() = 5 }', '',
].join('\n')
const LINES = '{ fun f() = g(); fun h() = f() }'

describe('#812 the syntax tier gives a Java and a Kotlin override an overrides edge', () => {
  let dataDir: string
  const overrides = () => withSnapshot(dataDir, (db) => rows(db, 'overrides').map((r) => `${r.from} -> ${r.to}`))
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({ 'j/pom.xml': '<project/>', 'j/src/main/java/Repo.java': JAVA, 'settings.gradle.kts': 'include("app")\n', 'app/build.gradle.kts': '', 'app/src/main/kotlin/p/repo.kt': KT }))
  }, 300000)

  it('FR8730 a Java method gets an overrides edge to the method it overrides, resolved and read as inferred, with its rule; the nearest declaration in each branch is the target', () => {
    expect(overrides()).toEqual(expect.arrayContaining(['CityRepo.select -> Repo.select', 'CityRepo.pick(int) -> Repo.pick', 'Draw.accept(A) -> Shape.accept(A)']))
    withSnapshot(dataDir, (db) => {
      const row = rows(db, 'overrides').find((r) => r.from === 'CityRepo.select')!
      expect(row).toMatchObject({ resolution: 'resolved', detail: { rule: 'java_override', inferred: 'name_match' } })
      expect(row.line).toBe(5)
    })
  })

  it('FR8731 an overload takes the edge of the parameters it writes, a generic base\'s type variable is filled in, and a static, a private or a differently typed method has none', () => {
    const all = overrides()
    expect(all).toContain('Draw.accept(B) -> Shape.accept(B)')
    expect(all).not.toContain('Draw.accept(B) -> Shape.accept(A)')
    expect(all).toContain('Crate.put -> Box.put')
    expect(all.filter((x) => x.startsWith('CityRepo.pick(String)'))).toEqual([])
    expect(all.filter((x) => /util|hidden/.test(x))).toEqual([])
  })

  it('FR8732 a method in an anonymous class has no edge', () => {
    expect(overrides().filter((x) => x.startsWith('Use.'))).toEqual([])
  })

  it('FR8733 a Kotlin function marked override gets an overrides edge, by the same rules; one without the marker has none', () => {
    expect(overrides().filter((x) => x.startsWith('p.')).sort()).toEqual(['p.CityRepo.area -> p.Shape.area', 'p.CityRepo.pick(Int) -> p.Repo.pick', 'p.CityRepo.select -> p.Repo.select'])
    withSnapshot(dataDir, (db) => expect(rows(db, 'overrides').find((r) => r.from === 'p.CityRepo.select')).toMatchObject({ resolution: 'resolved', detail: { rule: 'kotlin_override', inferred: 'name_match' } }))
  })

  it('FR8734 a call through the base reaches the override: get_relationships, analyze_impact and trace_paths follow the edge (Java by a typed parameter, Kotlin by a bare call in the base)', () => {
    for (const [override, caller] of [['CityRepo.select', 'Use.f'], ['p.CityRepo.select', 'p.Repo.run']] as const) {
      const id = symbolId(dataDir, override)
      const inbound = tool(dataDir, 'get_relationships', { subject_id: id, direction: 'in', types: ['calls'] }).data.relationships as Array<{ other: { qualified_name: string }; via?: { qualified_name: string } }>
      expect(inbound.map((r) => r.other.qualified_name)).toEqual([caller])
      expect(inbound[0]!.via?.qualified_name).toBe(override.replace('CityRepo', 'Repo'))
      expect((tool(dataDir, 'analyze_impact', { subject_ids: [id] }).data.dependents as Array<{ qualified_name: string }>).map((d) => d.qualified_name)).toContain(caller)
      expect((tool(dataDir, 'trace_paths', { source_id: symbolId(dataDir, caller), target_id: id }).data.paths as unknown[]).length).toBeGreaterThan(0)
    }
  })
})

describe('#813 a Kotlin class body on one line is read as the same code over lines', () => {
  const FORMS = {
    line: `package p\nclass A ${LINES}\nclass B { val x = 1 }\nopen class C { open fun select() = 1 }\nclass D : C() { override fun select() = 2 }\nfun g() = 1\n`,
    split: 'package p\nclass A {\n  fun f() = g()\n  fun h() = f()\n}\nclass B {\n  val x = 1\n}\nopen class C {\n  open fun select() = 1\n}\nclass D : C() {\n  override fun select() = 2\n}\nfun g() = 1\n',
  }
  const read = async (text: string) => {
    const { dataDir } = await indexedRepo({ 'settings.gradle.kts': 'include("app")\n', 'app/build.gradle.kts': '', 'app/src/main/kotlin/p/a.kt': text })
    return withSnapshot(dataDir, (db) => ({
      symbols: (db.prepare("select s.qualified_name || ' ' || s.kind as n from symbol s join file f on f.id = s.file_id where f.path like '%.kt' order by n").all() as Array<{ n: string }>).map((r) => r.n),
      relations: rows(db, 'calls', 'inherits', 'overrides').map((r) => `${r.type} ${r.from} ${r.to ?? ''} ${r.resolution} ${r.candidates.join(',')}`),
    }))
  }

  it('FR8740 a file of classes whose bodies end on the line of their last member yields the symbols and the calls of the same code split over lines', async () => {
    const [line, split] = [await read(FORMS.line), await read(FORMS.split)]
    expect(split.symbols).toEqual(['p.A class', 'p.A.f function', 'p.A.h function', 'p.B class', 'p.C class', 'p.C.select function', 'p.D class', 'p.D.select function', 'p.g function', 'app/src/main/kotlin/p/a module'].sort())
    expect(line).toEqual(split)
    expect(line.relations).toEqual(expect.arrayContaining(['calls p.A.h  candidate p.A.f@app/src/main/kotlin/p/a.kt', 'overrides p.D.select p.C.select resolved ']))
  }, 120000)

  it('FR8741 a nested class and a lambda on the last line of a body are read too', async () => {
    const text = 'package p\nclass O { class I { fun f() = 1 } }\nclass P { fun m() = listOf(1).map { it + 1 } }\nfun g() = 1\n'
    const { symbols } = await read(text)
    expect(symbols).toEqual(expect.arrayContaining(['p.O class', 'p.O.I class', 'p.O.I.f function', 'p.P class', 'p.P.m function', 'p.g function']))
  }, 120000)
})
