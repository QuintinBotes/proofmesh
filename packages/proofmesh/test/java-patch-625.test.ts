import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexRepository } from '../src/indexer/coordinator.js'
import { cli, indexedRepo, tmpDir } from './helpers.js'

// #625 FR11570 to FR11573: a one-edit index of a Java, Kotlin, PHP or Ruby repository patches the newest snapshot as a Go one does, file by file in the
// syntax tier, and seals the snapshot a clean index of the same tree seals. FR11574 lists them.
/** An edit, and for one a patch must not take, the start of the reason it gives for building whole. */
type Edit = [string, (repo: string) => void, string?]
const write = (repo: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text) }
const edit = (repo: string, file: string, from: string | RegExp, to: string) => { const p = path.join(repo, file), was = fs.readFileSync(p, 'utf8'), now = was.replace(from, to); expect(now).not.toBe(was); fs.writeFileSync(p, now) }
const remove = (repo: string, file: string) => fs.rmSync(path.join(repo, file))

const J = 'src/main/java/shop/'
const JAVA: { files: Record<string, string>; edits: Edit[] } = {
  files: {
    'settings.gradle': '',
    [`${J}Notifier.java`]: 'package shop;\npublic interface Notifier { void send(); }\n',
    [`${J}Base.java`]: 'package shop;\npublic class Base { public int base() { return 1; } }\n',
    [`${J}Other.java`]: 'package shop;\npublic class Other { public int other() { return 2; } }\n',
    [`${J}Mailer.java`]: 'package shop;\nimport org.springframework.stereotype.Service;\n@Service\npublic class Mailer extends Base implements Notifier {\n  public void send() { base(); }\n}\n',
    [`${J}Repo.java`]: 'package shop;\nimport org.springframework.stereotype.Repository;\n@Repository\npublic class Repo { public int find() { return 0; } }\n',
    [`${J}Orders.java`]: 'package shop;\nimport java.util.List;\nimport org.springframework.stereotype.Component;\n@Component\npublic class Orders {\n  private final Repo repo;\n  public Orders(Repo repo) { this.repo = repo; }\n  public int total() { return repo.find() + new Mailer().base(); }\n  public Object later() { return new Audit(); }\n}\n',
    [`${J}util/Text.java`]: 'package shop.util;\npublic class Text { public static String trim(String s) { return s; } }\n',
    [`${J}Report.java`]: 'package shop;\nimport shop.util.Text;\npublic class Report { public String title() { return Text.trim("x"); } }\n',
  },
  // Each edit is applied on top of the ones before, as a developer's edits are; none returns to a tree indexed before, which would publish nothing new.
  edits: [
    ['FR11570 a method appended to a class', (r) => edit(r, `${J}Repo.java`, /\}\n$/, '  public int count() { return 1; }\n}\n')],
    ['FR11570 a class added to a file', (r) => edit(r, `${J}Base.java`, /$/, 'class Helper { int help() { return new Base().base(); } }\nclass Spare { }\n')],
    ['FR11570 a class removed from a file', (r) => edit(r, `${J}Base.java`, /class Helper .*\n/, '')],
    ['FR11571 a base class changed', (r) => edit(r, `${J}Mailer.java`, 'extends Base', 'extends Other')],
    ['FR11571 an import changed', (r) => edit(r, `${J}Report.java`, 'import shop.util.Text;', 'import shop.util.*;')],
    ['FR11572 a Spring bean annotation removed', (r) => edit(r, `${J}Repo.java`, '@Repository\n', '')],
    ['FR11572 a Spring bean annotation added', (r) => edit(r, `${J}Other.java`, 'public class Other', 'import org.springframework.stereotype.Service;\n@Service\npublic class Other')],
    ['FR11573 a file added that a call in an unedited file names', (r) => write(r, `${J}Audit.java`, 'package shop;\nimport org.springframework.stereotype.Component;\n@Component\npublic class Audit extends Base { public int audit() { return base(); } }\n')],
    ['FR11573 a file deleted', (r) => remove(r, `${J}Report.java`)],
  ],
}

const K = 'src/main/kotlin/shop/'
const KOTLIN: { files: Record<string, string>; edits: Edit[] } = {
  files: {
    'settings.gradle.kts': '',
    [`${K}Base.kt`]: 'package shop\n\nopen class Base {\n    fun base(): Int = 1\n}\n',
    [`${K}Other.kt`]: 'package shop\n\nopen class Other {\n    fun other(): Int = 2\n}\n',
    [`${K}Mailer.kt`]: 'package shop\n\nimport org.springframework.stereotype.Service\n\n@Service\nclass Mailer : Base() {\n    fun send() { base() }\n}\n',
    [`${K}Repo.kt`]: 'package shop\n\nimport org.springframework.stereotype.Repository\n\n@Repository\nclass Repo {\n    fun find(): Int = 0\n}\n',
    [`${K}Orders.kt`]: 'package shop\n\nimport org.springframework.stereotype.Component\n\n@Component\nclass Orders(private val repo: Repo) {\n    fun total(): Int = repo.find() + Mailer().base()\n    fun later(): Any = Audit()\n}\n',
    [`${K}util/Text.kt`]: 'package shop.util\n\nobject Text {\n    fun trim(s: String): String = s\n}\n',
    [`${K}Report.kt`]: 'package shop\n\nimport shop.util.Text\n\nclass Report {\n    fun title(): String = Text.trim("x")\n}\n',
  },
  edits: [
    ['FR11570 a function appended to a class', (r) => edit(r, `${K}Repo.kt`, /\}\n$/, '    fun count(): Int = 1\n}\n')],
    ['FR11570 a class added to a file', (r) => edit(r, `${K}Base.kt`, /$/, '\nclass Helper {\n    fun help(): Int = Base().base()\n}\n\nclass Spare\n')],
    ['FR11570 a class removed from a file', (r) => edit(r, `${K}Base.kt`, /\nclass Helper \{\n.*\n\}\n/, '')],
    ['FR11571 a base class changed', (r) => edit(r, `${K}Mailer.kt`, ': Base()', ': Other()')],
    ['FR11571 an import changed', (r) => edit(r, `${K}Report.kt`, 'import shop.util.Text', 'import shop.util.*')],
    ['FR11572 a Spring bean annotation removed', (r) => edit(r, `${K}Repo.kt`, '@Repository\n', '')],
    ['FR11572 a Spring bean annotation added', (r) => edit(r, `${K}Other.kt`, 'open class Other', 'import org.springframework.stereotype.Service\n\n@Service\nopen class Other')],
    ['FR11573 a file added that a call in an unedited file names', (r) => write(r, `${K}Audit.kt`, 'package shop\n\nimport org.springframework.stereotype.Component\n\n@Component\nclass Audit : Base() {\n    fun audit(): Int = base()\n}\n')],
    ['FR11573 a file deleted', (r) => remove(r, `${K}Report.kt`)],
  ],
}

const PHP: { files: Record<string, string>; edits: Edit[] } = {
  files: {
    'composer.json': '{"name": "example/shop", "autoload": {"psr-4": {"Shop\\\\": "src/"}}}\n',
    'src/Notifier.php': '<?php\nnamespace Shop;\n\ninterface Notifier\n{\n    public function send(): void;\n}\n',
    'src/Base.php': '<?php\nnamespace Shop;\n\nclass Base\n{\n    public function base(): int { return 1; }\n}\n',
    'src/Other.php': '<?php\nnamespace Shop;\n\nclass Other\n{\n    public function other(): int { return 2; }\n}\n',
    'src/Mailer.php': '<?php\nnamespace Shop;\n\nclass Mailer extends Base implements Notifier\n{\n    public function send(): void { $this->base(); }\n}\n',
    'src/Orders.php': '<?php\nnamespace Shop;\n\nclass Orders\n{\n    public function total(): int { return (new Mailer())->base(); }\n    public function later(): object { return new Audit(); }\n}\n',
    'src/Util/Text.php': '<?php\nnamespace Shop\\Util;\n\nclass Text\n{\n    public static function trim(string $s): string { return $s; }\n}\n',
    'src/Report.php': '<?php\nnamespace Shop;\n\nuse Shop\\Util\\Text;\n\nclass Report\n{\n    public function title(): string { return Text::trim("x"); }\n}\n',
  },
  edits: [
    ['FR11570 a method appended to a class', (r) => edit(r, 'src/Other.php', /\}\n$/, '    public function count(): int { return 1; }\n}\n')],
    ['FR11570 a class added to a file', (r) => edit(r, 'src/Base.php', /$/, '\nclass Helper\n{\n    public function help(): int { return (new Base())->base(); }\n}\n\nclass Spare\n{\n}\n')],
    ['FR11570 a class removed from a file', (r) => edit(r, 'src/Base.php', /\nclass Helper\n\{\n.*\n\}\n/, '')],
    ['FR11571 a base class changed', (r) => edit(r, 'src/Mailer.php', 'extends Base', 'extends Other')],
    ['FR11571 an import changed', (r) => edit(r, 'src/Report.php', 'use Shop\\Util\\Text;', 'use Shop\\Util\\Text as Txt;')],
    ['FR11573 a file added that a call in an unedited file names', (r) => write(r, 'src/Audit.php', '<?php\nnamespace Shop;\n\nclass Audit extends Base\n{\n    public function audit(): int { return $this->base(); }\n}\n')],
    ['FR11573 a file deleted', (r) => remove(r, 'src/Report.php')],
  ],
}

const RUBY: { files: Record<string, string>; edits: Edit[] } = {
  files: {
    'Gemfile': "source 'https://example.com'\n",
    'config/routes.rb': "Rails.application.routes.draw do\n  get '/orders', to: 'orders#index'\nend\n",
    'app/controllers/orders_controller.rb': 'class OrdersController < ApplicationController\n  def index\n    head :ok\n  end\nend\n',
    'lib/shop/base.rb': 'module Shop\n  class Base\n    def base\n      1\n    end\n  end\nend\n',
    'lib/shop/other.rb': 'module Shop\n  class Other\n    def other\n      2\n    end\n  end\nend\n',
    'lib/shop/mailer.rb': "require_relative 'base'\n\nmodule Shop\n  class Mailer < Base\n    def deliver\n      base\n    end\n  end\nend\n",
    'lib/shop/orders.rb': "require_relative 'mailer'\n\nmodule Shop\n  class Orders\n    def total\n      Mailer.new.base\n    end\n\n    def later\n      Audit.new\n    end\n  end\nend\n",
    'lib/shop/util/text.rb': 'module Shop\n  module Util\n    class Text\n      def self.trim(s)\n        s\n      end\n    end\n  end\nend\n',
    'lib/shop/report.rb': "require_relative 'util/text'\n\nmodule Shop\n  class Report\n    def title\n      Util::Text.trim('x')\n    end\n  end\nend\n",
  },
  edits: [
    ['FR11570 a method appended to a class', (r) => edit(r, 'lib/shop/other.rb', /  end\nend\n$/, '\n    def count\n      1\n    end\n  end\nend\n')],
    ['FR11570 a class added to a file', (r) => edit(r, 'lib/shop/base.rb', /$/, '\nmodule Shop\n  class Helper\n    def help\n      Base.new.base\n    end\n  end\n\n  class Spare\n  end\nend\n')],
    ['FR11570 a class removed from a file', (r) => edit(r, 'lib/shop/base.rb', /  class Helper\n(.*\n){4}\n/, '')],
    ['FR11571 a base class changed', (r) => edit(r, 'lib/shop/mailer.rb', '< Base', '< Other')],
    ['FR11571 an import changed', (r) => edit(r, 'lib/shop/report.rb', "require_relative 'util/text'", "require 'shop/util/text'")],
    ['FR11573 a file added that a call in an unedited file names', (r) => write(r, 'lib/shop/audit.rb', "require_relative 'base'\n\nmodule Shop\n  class Audit < Base\n    def audit\n      base\n    end\n  end\nend\n")],
    ['FR11573 a file deleted', (r) => remove(r, 'lib/shop/report.rb')],
    ['FR11570 a method no route names appended to a Rails controller', (r) => edit(r, 'app/controllers/orders_controller.rb', /  end\nend\n$/, '  end\n\n  def show\n    head :ok\n  end\nend\n')],
    ['FR11573 a Rails route added: the workspace facts change, so it builds whole', (r) => edit(r, 'config/routes.rb', /end\n$/, "  get '/orders/:id', to: 'orders#show'\nend\n"), 'the workspace facts of syntax changed'],
  ],
}

const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

/** Indexes the tree as it is now from nothing, in a data directory of its own. */
function clean(repo: string): { dataDir: string; id: string } {
  const dataDir = tmpDir('pm-625-jvm-cold-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', dataDir, ...args]).status).toBe(0)
  const r = cli(['--data-dir', dataDir, 'index', repo])
  expect(r.status, r.stderr).toBe(0)
  return { dataDir, id: /snapshot (snap_\w+) published/.exec(r.stdout)![1]! }
}

describe('#625 a one-edit Java, Kotlin, PHP or Ruby index patches the snapshot file by file', () => {
  for (const [language, { files, edits }] of [['Java', JAVA], ['Kotlin', KOTLIN], ['PHP', PHP], ['Ruby', RUBY]] as const) {
    it(`FR11570 FR11571 FR11572 FR11573 every ${language} edit kind is patched, not rebuilt, and seals the snapshot a clean index of the same tree seals`, async () => {
      const { repo, dataDir, repoId } = await indexedRepo(files)
      for (const [name, apply, whole] of edits) {
        apply(repo)
        const result = await indexRepository(dataDir, repoId)
        if (whole) expect(result.built_whole, name).toContain(whole)
        else expect({ name, patched: result.patched, built_whole: result.built_whole }).toEqual({ name, patched: true, built_whole: undefined })
        const cold = clean(repo)
        expect(result.snapshotId, name).toBe(cold.id)
        expect(dump(dataDir, result.snapshotId), name).toBe(dump(cold.dataDir, cold.id))
      }
    }, 900000)
  }
})
