import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, rows, tool, withSnapshot } from './helpers.js'

// #1093 (rest): auto-configuration lists (FR11020, FR11021), @Conditional labels (FR11022), the same model for Kotlin (FR11023, FR11024).
// FR11025 is the note; FR11026 is the traceability of all.
const J = 'src/main/java/shop/'
const K = 'src/main/kotlin/shop/'
const files = {
  'settings.gradle': '',
  [`${J}Notifier.java`]: 'package shop;\npublic interface Notifier { void send(); }\n',
  [`${J}Clock.java`]: 'package shop;\npublic class Clock { }\n',
  [`${J}Repo.java`]: 'package shop;\nimport org.springframework.stereotype.Repository;\n@Repository\npublic class Repo { }\n',
  [`${J}ClockAutoConfiguration.java`]: 'package shop;\nimport org.springframework.boot.autoconfigure.AutoConfiguration;\nimport org.springframework.boot.autoconfigure.condition.*;\nimport org.springframework.context.annotation.Bean;\n@AutoConfiguration\n@ConditionalOnClass(Clock.class)\npublic class ClockAutoConfiguration {\n  @Bean\n  @ConditionalOnMissingBean\n  Clock clock() { return new Clock(); }\n  @Bean Notifier plain() { return null; }\n}\n',
  [`${J}OtherAutoConfiguration.java`]: 'package shop;\nimport org.springframework.boot.autoconfigure.AutoConfiguration;\n@AutoConfiguration\npublic class OtherAutoConfiguration { }\n',
  [`${K}KtNotifier.kt`]: 'package shop\ninterface KtNotifier { fun send() }\n',
  [`${K}KtClock.kt`]: 'package shop\nclass KtClock\n',
  [`${K}KtRepo.kt`]: 'package shop\nimport org.springframework.stereotype.Repository\n@Repository\nclass KtRepo\n',
  [`${K}KtOther.kt`]: 'package shop\nimport org.springframework.boot.autoconfigure.AutoConfiguration\n@AutoConfiguration\nclass KtOther\n',
  [`${K}KtMailer.kt`]: 'package shop\nimport org.springframework.stereotype.Service\nimport org.springframework.beans.factory.annotation.Autowired\n@Service\nclass KtMailer(private val repo: KtRepo, val notes: List<KtNotifier>, val name: String) : KtNotifier {\n  @Autowired lateinit var clock: KtClock\n  override fun send() {}\n}\n',
  [`${K}KtConfiguration.kt`]: 'package shop\nimport org.springframework.context.annotation.*\nimport org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean\n@Configuration\n@Import(KtOther::class)\nclass KtConfiguration {\n  @Bean @ConditionalOnMissingBean fun repoFor(clock: KtClock): KtRepo = KtRepo()\n}\n',
  'src/main/resources/META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports': '# the auto-configurations\nshop.ClockAutoConfiguration\n\n  shop.Missing\n',
  'src/main/resources/META-INF/spring.factories': 'org.springframework.context.ApplicationListener=shop.Nope\norg.springframework.boot.autoconfigure.EnableAutoConfiguration=\\\n  shop.OtherAutoConfiguration,\\\n  shop.KtConfiguration\n',
}

describe('#1093 Spring: auto-configuration lists, conditions and Kotlin', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(files)) }, 300000)
  // A row from a file has no source symbol, which `rows` joins on.
  const refs = () => withSnapshot(dataDir, (db) => (db.prepare("select a.detail, (select group_concat(s.qualified_name || '@' || f.path) from assertion_candidate c join symbol s on s.id = c.symbol_id join file f on f.id = s.file_id where c.assertion_id = a.id) as cand from assertion a where json_extract(a.detail, '$.rule') = 'spring_imports' order by a.id").all() as Array<{ detail: string; cand: string | null }>).map((r) => { const d = JSON.parse(r.detail) as { form: string; name: string }; return `${d.form} ${d.name} -> ${r.cand ?? 'unbound'}` }))
  const relation = (...types: string[]) => withSnapshot(dataDir, (db) => rows(db, ...types).filter((r) => r.detail?.rule === 'spring_bean' || r.detail?.form).map((r) => `${r.type} ${r.from} -> ${r.to ?? (r.candidates as string[])[0]}`))

  it('FR11020 a line of AutoConfiguration.imports names a class it binds to; a comment, a blank line and a class the repository lacks bind nothing', () => {
    const r = refs()
    expect(r).toContain(`auto_configuration_imports shop.ClockAutoConfiguration -> shop.ClockAutoConfiguration@${J}ClockAutoConfiguration.java`)
    expect(r).toContain('auto_configuration_imports shop.Missing -> unbound')
    expect(r.filter((x) => x.startsWith('auto_configuration_imports'))).toHaveLength(2)
  }, 240000)
  it('FR11021 the EnableAutoConfiguration entry of spring.factories, over continued lines, names its classes, Java or Kotlin; another key names none', () => {
    const r = refs()
    expect(r).toContain(`spring_factories shop.OtherAutoConfiguration -> shop.OtherAutoConfiguration@${J}OtherAutoConfiguration.java`)
    expect(r).toContain(`spring_factories shop.KtConfiguration -> shop.KtConfiguration@${K}KtConfiguration.kt`)
    expect(r.filter((x) => x.startsWith('spring_factories'))).toHaveLength(2)
  }, 240000)
  it('FR11022 a @Conditional* annotation of the class or the @Bean method is the condition label of the registration rows, never evaluated', () => {
    const out = JSON.stringify(tool(dataDir, 'get_relationships', { subject_id: { name: 'shop.ClockAutoConfiguration.clock', path: `${J}ClockAutoConfiguration.java` }, types: ['registered_as'], direction: 'out', envelope: 'compact' }))
    expect(out).toContain('ConditionalOnClass(Clock.class); ConditionalOnMissingBean')
    const plain = JSON.stringify(tool(dataDir, 'get_relationships', { subject_id: { name: 'shop.ClockAutoConfiguration.plain', path: `${J}ClockAutoConfiguration.java` }, types: ['registered_as'], direction: 'out', envelope: 'compact' }))
    expect(plain).toContain('ConditionalOnClass(Clock.class)')
    expect(plain).not.toContain('MissingBean')
  }, 300000)
  it('FR11023 a Kotlin stereotype class is registered as itself and its interface; its constructor, @Autowired property and @Bean function parameters inject, a List by its element and a String not at all', () => {
    const reg = relation('registered_as'), inj = relation('injects')
    expect(reg).toContain('registered_as shop.KtMailer -> shop.KtMailer')
    expect(reg).toContain(`registered_as shop.KtMailer -> shop.KtNotifier@${K}KtNotifier.kt`)
    expect(inj).toContain(`injects shop.KtMailer -> shop.KtRepo@${K}KtRepo.kt`)
    expect(inj).toContain(`injects shop.KtMailer -> shop.KtNotifier@${K}KtNotifier.kt`)
    expect(inj).toContain(`injects shop.KtMailer -> shop.KtClock@${K}KtClock.kt`)
    expect(inj.filter((x) => x.startsWith('injects shop.KtMailer'))).toHaveLength(3)
  }, 240000)
  it('FR11024 a Kotlin @Bean function registers its return type and an @Import class literal references its configuration', () => {
    expect(relation('registered_as')).toContain(`registered_as shop.KtConfiguration.repoFor -> shop.KtRepo@${K}KtRepo.kt`)
    expect(relation('injects')).toContain(`injects shop.KtConfiguration.repoFor -> shop.KtClock@${K}KtClock.kt`)
    expect(withSnapshot(dataDir, (db) => rows(db, 'references').map((r) => `${r.from} -> ${r.to ?? (r.candidates as string[] | undefined)?.[0]}`))).toContain(`shop.KtConfiguration -> shop.KtOther@${K}KtOther.kt`)
  }, 240000)
  it('FR11025 the note says what is read, and names Kotlin and the lists as read', () => {
    const out = JSON.stringify(tool(dataDir, 'get_relationships', { subject_id: { name: 'shop.ClockAutoConfiguration', path: `${J}ClockAutoConfiguration.java` }, direction: 'both' }))
    expect(out).toContain('in Java and Kotlin')
    expect(out).not.toContain('Java only')
  }, 300000)
})
