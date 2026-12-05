import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, rows, tool, withSnapshot } from './helpers.js'

// #1093 Spring dependency injection for Java: stereotype beans (FR10980), @Bean methods (FR10981), constructor and @Autowired injection (FR10982),
// @Import class literals (FR10983). FR10984 is the narrowed "not read" note; FR10985 is the traceability of all.
const P = 'src/main/java/shop/'
const files = {
  'settings.gradle': '',
  [`${P}Notifier.java`]: 'package shop;\npublic interface Notifier { void send(); }\n',
  [`${P}Mailer.java`]: 'package shop;\nimport org.springframework.stereotype.Service;\n@Service\npublic class Mailer implements Notifier { public void send() {} }\n',
  [`${P}Repo.java`]: 'package shop;\nimport org.springframework.stereotype.Repository;\n@Repository\npublic class Repo { }\n',
  [`${P}Clock.java`]: 'package shop;\npublic class Clock { }\n',
  [`${P}Extra.java`]: 'package shop;\npublic class Extra { }\n',
  [`${P}Orders.java`]: 'package shop;\nimport java.util.List;\nimport org.springframework.beans.factory.annotation.Autowired;\nimport org.springframework.stereotype.Component;\n@Component\npublic class Orders {\n  @Autowired private Repo repo;\n  private final List<Notifier> notifiers;\n  private final String name;\n  public Orders(List<Notifier> notifiers, String name) { this.notifiers = notifiers; this.name = name; }\n}\n',
  [`${P}ShopConfiguration.java`]: 'package shop;\nimport org.springframework.context.annotation.*;\n@Configuration @Import(Extra.class)\npublic class ShopConfiguration {\n  @Bean Clock clock(Repo repo) { return new Clock(); }\n}\n',
}

describe('#1093 Spring DI', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(files)) }, 300000)
  const relation = (...types: string[]) => withSnapshot(dataDir, (db) => rows(db, ...types).filter((r) => r.detail?.rule === 'spring_bean' || r.detail?.form).map((r) => `${r.type} ${r.from} -> ${r.to ?? (r.candidates as string[])[0]}`))

  it('FR10980 a stereotype class is registered as itself and as the interface it implements', () => {
    const r = relation('registered_as')
    expect(r).toContain('registered_as shop.Mailer -> shop.Mailer')
    expect(r).toContain(`registered_as shop.Mailer -> shop.Notifier@${P}Notifier.java`)
    expect(r).toContain('registered_as shop.Repo -> shop.Repo')
  }, 240000)
  it('FR10981 a @Bean method of a configuration class registers its return type', () => {
    expect(relation('registered_as')).toContain(`registered_as shop.ShopConfiguration.clock -> shop.Clock@${P}Clock.java`)
  }, 240000)
  it('FR10982 the one constructor\'s parameters, @Autowired fields and @Bean parameters inject beans, a List by its element and a String not at all', () => {
    const r = relation('injects')
    expect(r).toContain(`injects shop.Orders -> shop.Notifier@${P}Notifier.java`)
    expect(r).toContain(`injects shop.Orders -> shop.Repo@${P}Repo.java`)
    expect(r).toContain(`injects shop.ShopConfiguration.clock -> shop.Repo@${P}Repo.java`)
    expect(r.filter((x) => x.startsWith('injects shop.Orders'))).toHaveLength(2)
  }, 240000)
  it('FR10983 an @Import class literal references the imported configuration', () => {
    expect(relation('references')).toContain(`references shop.ShopConfiguration -> shop.Extra@${P}Extra.java`)
  }, 240000)
  it('FR10984 the note names what is read and what is not', () => {
    const out = JSON.stringify(tool(dataDir, 'get_relationships', { subject_id: { name: 'shop.ShopConfiguration', path: `${P}ShopConfiguration.java` }, direction: 'both' }))
    expect(out).toContain('AutoConfiguration.imports')
    expect(out).toContain('in Java and Kotlin')
  }, 300000)
})
