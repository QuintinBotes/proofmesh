import { defaultExclude, defineConfig } from 'vitest/config'

// FR2364 measures lookup CPU time (#815). Still finish its file before the rest of the suite spawns indexers, so its caches are not evicted mid-run.
export function testProjects(definitions: string, include: string[]) {
  return [
    { extends: true, test: { name: 'definitions', include: [definitions] } },
    { extends: true, test: { name: 'suite', include, exclude: [...defaultExclude, definitions], sequence: { groupOrder: 1 } } },
  ]
}

export default defineConfig({
  test: {
    projects: testProjects('packages/proofmesh/test/definition-at.test.ts', ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts']),
    globalSetup: ['packages/proofmesh/test/global-setup.ts'],
    testTimeout: 60000,
    hookTimeout: 180000,
    pool: 'forks',
    // Tests commit to throwaway repositories; the person's own git hooks (a global core.hooksPath) would run on each commit, seconds apiece under load (#186).
    env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null' },
  },
})
