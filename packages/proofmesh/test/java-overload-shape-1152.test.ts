import { describe, expect, it } from 'vitest'
import { indexedRepo, symbolId, tool } from './helpers.js'

const APP = `package demo;

public class App {
	public static String run(Class<?> source, String... args) {
		return run(new Class<?>[] { source }, args);
	}

	public static String run(Class<?>[] sources, String[] args) {
		return new App(sources).run(args);
	}

	private final Class<?>[] sources;

	App(Class<?>[] sources) {
		this.sources = sources;
	}

	public String run(String... args) {
		return "ok" + args.length;
	}
}
`

describe('FR11350 to FR11352 a Java call binds only the overloads its arguments can reach (#1152)', () => {
  it('FR11350 FR11351 FR11352 two array arguments, one of them `new Class<?>[]{...}`, is not a caller of run(String...)', async () => {
    const { dataDir } = await indexedRepo({ 'src/main/java/demo/App.java': APP })
    const callers = (name: string) => (tool(dataDir, 'get_relationships', { subject_id: symbolId(dataDir, `demo.App.${name}`), direction: 'in', types: ['calls'] }).data as { relationships: Array<{ other: { qualified_name: string }; site: { start_line: number } }> }).relationships.map((r) => `${r.other.qualified_name}:${r.site.start_line}`)
    expect(callers('run(String...)')).toEqual(["demo.App.run(Class<?>[],String[]):9"])
    expect(callers('run(Class<?>[],String[])')).toEqual(["demo.App.run(Class<?>,String...):5"])
  }, 240000)
})
