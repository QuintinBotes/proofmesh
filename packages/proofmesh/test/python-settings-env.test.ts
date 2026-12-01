import { describe, expect, it } from 'vitest'
import { reads } from '../src/indexer/env-vars.js'
import { indexedRepo, withSnapshot } from './helpers.js'

const SETTINGS = `from pydantic_settings import BaseSettings, SettingsConfigDict

class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="DEMO_APP_")
    debug: bool = False
    log_level: str = "info"
`

describe('pydantic-settings env reads', () => {
  it('#495 each field reads PREFIX + NAME, cited at the field name', () => {
    const found = reads('settings.py', 'python', SETTINGS)
    expect(found.map((r) => r.name)).toEqual(['DEMO_APP_DEBUG', 'DEMO_APP_LOG_LEVEL'])
    expect(found.map((r) => r.site.end_byte - r.site.start_byte)).toEqual([5, 9])
  })

  it('#495 a settings class with no env_prefix reads the field name in capitals; any other class reads nothing', () => {
    expect(reads('s.py', 'python', 'class S(BaseSettings):\n    port: int = 1\n').map((r) => r.name)).toEqual(['PORT'])
    expect(reads('s.py', 'python', 'class Plain:\n    port: int = 1\n# BaseSettings\n')).toEqual([])
  })

  it('#495 the Compose service that sets them is linked to Settings', async () => {
    const { dataDir } = await indexedRepo({
      'app/settings.py': SETTINGS,
      'docker-compose.yaml': 'services:\n  web:\n    image: x\n    environment:\n      DEMO_APP_DEBUG: "1"\n      DEMO_APP_LOG_LEVEL: debug\n',
    })
    const edges = withSnapshot(dataDir, (db) => db.prepare("select s.qualified_name as src, t.name as name from assertion a join symbol s on s.id = a.source_id join symbol t on t.id = a.target_id where a.type = 'reads_env' order by t.name").all() as Array<{ src: string; name: string }>)
    expect(edges.map((e) => e.src)).toEqual(["app/settings:Settings", "app/settings:Settings"])
    expect(edges.map((e) => e.name)).toEqual(['DEMO_APP_DEBUG', 'DEMO_APP_LOG_LEVEL'])
  }, 120_000)
})
