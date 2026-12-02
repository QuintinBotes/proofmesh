import Database from 'better-sqlite3'
import { beforeAll, describe, expect, it } from 'vitest'
import { meets, meetsSql } from '../src/meshstore/closed.js'
import { forwardReach } from '../src/query/static-reads.js'
import { indexedRepo, symbolId, tool, withSnapshot } from './helpers.js'

// #716, from the synthetic repro of the issue and the cases its filter must leave alone (C# adapter, no build evaluation). FR7777 is the trace of each behaviour below.
const FILES = {
  'App.csproj': '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>\n',
  'Model.cs': [
    'namespace Demo;',
    'public class City { public int Id { get; set; } }',
    'public class Bill { public int Id { get; set; } }',
    'public interface IRepo<T> { IReadOnlyList<T> Select(string term); int Count { get; } }',
    'public sealed class CityRepo : IRepo<City> { public IReadOnlyList<City> Select(string term) => new List<City>(); public int Count => 1; }',
    'public sealed class BillRepo : IRepo<Bill> { public IReadOnlyList<Bill> Select(string term) => new List<Bill>(); public int Count => 2; }',
    'public sealed class Cities {',
    '    private readonly IRepo<City> _repo;',
    '    public Cities(IRepo<City> repo) { _repo = repo; }',
    '    public IReadOnlyList<City> Search(string term) => _repo.Select(term);',
    '    public int Size() => _repo.Count;',
    '}',
    'public abstract class Store<T> { public abstract void Save(T item); }',
    'public sealed class CityStore : Store<City> { public override void Save(City item) { } }',
    'public sealed class BillStore : Store<Bill> { public override void Save(Bill item) { } }',
    'public sealed class Saver { public void Run(Store<City> s, City c) { s.Save(c); } }', '',
  ].join('\n'),
  // Nothing here may be filtered.
  'Keep.cs': [
    'namespace Keep;',
    'public class A { }', 'public class B : A { }',
    // An open argument, on the caller's side and on the implementer's, and a generic caller.
    'public interface IOpen<T> { void Go(); }',
    'public sealed class OpenA : IOpen<A> { public void Go() { } }',
    'public sealed class OpenAny<T> : IOpen<T> { public void Go() { } }',
    'public sealed class CallsOpen<T> { public void Run(IOpen<T> x) { x.Go(); } }',
    'public sealed class CallsFixed<T> { public void Run(IOpen<B> x) { x.Go(); } }',
    'public sealed class CallsMethod { public void Run<U>(IOpen<B> x) { x.Go(); } }',
    'public sealed class CallsB { public void Run(IOpen<B> x) { x.Go(); } }',
    // Variance: an IOut<B> is an IOut<A>, and an IIn<A> is an IIn<B>.
    'public interface IOut<out T> { T Get(); }',
    'public sealed class OutB : IOut<B> { public B Get() => new B(); }',
    'public sealed class CallsOut { public void Run(IOut<A> x) { x.Get(); } }',
    'public interface IIn<in T> { void Put(T x); }',
    'public sealed class InA : IIn<A> { public void Put(A x) { } }',
    'public sealed class CallsIn { public void Run(IIn<B> x) { x.Put(new B()); } }',
    // An argument that does not bind.
    'public sealed class CallsMissing { public void Run(IOpen<Missing> x) { x.Go(); } }',
    // One member for two constructions, and a base member a subclass uses for a second one.
    'public interface ITwo<T> { void Both(); }',
    'public sealed class Two : ITwo<A>, ITwo<B> { public void Both() { } }',
    'public class BaseA : ITwo<A> { public void Both() { } }',
    'public sealed class AlsoB : BaseA, ITwo<B> { }',
    'public sealed class CallsTwo { public void Run(ITwo<B> x) { x.Both(); } }',
    'public sealed class OnlyC : ITwo<string> { public void Both() { } }',
    // The same runtime type spelled two ways.
    'public interface IPair<T> { void Go(); }',
    'public sealed class Pair : IPair<(int a, int b)> { public void Go() { } }',
    'public sealed class CallsPair { public void Run(IPair<(int x, int y)> p) { p.Go(); } }',
    '#nullable enable',
    'public interface INull<T> { void Go(); }',
    'public sealed class NullA : INull<A?> { public void Go() { } }',
    'public sealed class CallsNull { public void Run(INull<A> p) { p.Go(); } }',
    // A generic base class between the interface and the class: its own edge is open.
    'public interface IMid<T> { void Go(); }',
    'public abstract class Mid<T> : IMid<T> { public abstract void Go(); }',
    'public sealed class MidA : Mid<A> { public override void Go() { } }',
    'public sealed class CallsMid { public void Run(IMid<A> x) { x.Go(); } }',
    // A method group, and an interface that extends a constructed one.
    'public interface INamed : IOpen<A> { }',
    'public sealed class CallsNamed { public Action Run(INamed x) => x.Go; }', '',
  ].join('\n'),
  'tests/CityTests.cs': 'namespace Demo.Tests;\npublic class CityTests { [Xunit.Fact] public void Searches() { new Demo.Cities(null!).Search("a"); } }\n',
}

type Path = { nodes: string[] }
describe('#716 dispatch from a call through a constructed generic type', () => {
  let dataDir: string
  const id = (name: string) => symbolId(dataDir, name)
  const reaches = (from: string, to: string) => (tool(dataDir, 'trace_paths', { source_id: id(from), target_id: id(to) }).data.paths as Path[]).length > 0
  const dependents = (name: string) => (tool(dataDir, 'analyze_impact', { subject_ids: [id(name)] }).data.dependents as Array<{ qualified_name: string }>).map((d) => d.qualified_name)
  const callers = (name: string, types = ['calls']) => {
    const data = tool(dataDir, 'get_relationships', { subject_id: id(name), direction: 'in', types }).data as { relationships: Array<{ other: { qualified_name: string } }>; totals: { in: number } }
    expect(data.totals.in).toBe(data.relationships.length)
    return data.relationships.map((r) => r.other.qualified_name)
  }
  const reach = (from: string) => withSnapshot(dataDir, (db) => {
    const names = db.prepare('select qualified_name from symbol where id = ?').pluck()
    return [...forwardReach(db, [id(from)], 8, 1000).depthOf.keys()].map((x) => names.get(x) as string)
  })
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(FILES)) }, 300000)

  it('FR7770 the C# adapter records the constructed types a call, a property read and an implements or overrides edge name', () => {
    const of = (type: string, target: string) => withSnapshot(dataDir, (db) => (db.prepare(`select s.qualified_name as source, json_extract(a.detail, '$.closed') as closed from assertion a join symbol s on s.id = a.source_id join symbol t on t.id = a.target_id
      where a.type = ? and t.qualified_name = ? order by s.qualified_name, closed`).all(type, target) as Array<{ source: string; closed: string | null }>).map((r) => [r.source, r.closed?.split('|').filter((t) => !t.includes('#')).join('|') ?? null]))
    expect(of('calls', 'Demo.IRepo<T>.Select')).toEqual([['Demo.Cities.Search', 'Demo.IRepo<Demo.City>']])
    expect(of('references', 'Demo.IRepo<T>.Count')).toEqual([['Demo.Cities.Size', 'Demo.IRepo<Demo.City>']])
    expect(of('implements', 'Demo.IRepo<T>.Select')).toEqual([['Demo.BillRepo.Select', 'Demo.IRepo<Demo.Bill>'], ['Demo.CityRepo.Select', 'Demo.IRepo<Demo.City>']])
    expect(of('overrides', 'Demo.Store<T>.Save')).toEqual([['Demo.BillStore.Save', 'Demo.Store<Demo.Bill>'], ['Demo.CityStore.Save', 'Demo.Store<Demo.City>']])
    expect(of('implements', 'Keep.ITwo<T>.Both')).toEqual([['Keep.BaseA.Both', 'Keep.ITwo<Keep.A>'], ['Keep.BaseA.Both', 'Keep.ITwo<Keep.B>'], ['Keep.OnlyC.Both', 'Keep.ITwo<string>'], ['Keep.Two.Both', 'Keep.ITwo<Keep.A>|Keep.ITwo<Keep.B>']])
    expect(of('calls', 'Keep.IOpen<T>.Go')).toEqual([['Keep.CallsB.Run', 'Keep.IOpen<Keep.B>'], ['Keep.CallsFixed<T>.Run', null], ['Keep.CallsMethod.Run', null], ['Keep.CallsMissing.Run', null], ['Keep.CallsOpen<T>.Run', null]])
    expect([...of('calls', 'Keep.IOut<T>.Get'), ...of('implements', 'Keep.IOut<T>.Get'), ...of('calls', 'Keep.IIn<T>.Put'), ...of('calls', 'Keep.IPair<T>.Go')].map((r) => r[1])).toEqual([null, null, null, null])
  })

  it('FR7771 trace_paths follows a call into the implementations of its own constructed type only', () => {
    expect(reaches('Demo.Cities.Search', 'Demo.CityRepo.Select')).toBe(true)
    expect(reaches('Demo.Cities.Search', 'Demo.BillRepo.Select')).toBe(false)
    expect(reaches('Demo.Saver.Run', 'Demo.CityStore.Save')).toBe(true)
    expect(reaches('Demo.Saver.Run', 'Demo.BillStore.Save')).toBe(false)
    // OpenAny<T> implements IOpen<T> and Two both constructions, so each could lead a path back up to the open member and down again.
    expect(reaches('Keep.CallsB.Run', 'Keep.OpenA.Go')).toBe(false)
    expect(reaches('Keep.CallsTwo.Run', 'Keep.OnlyC.Both')).toBe(false)
  })

  it('FR7772 analyze_impact does not list a caller of another constructed type', () => {
    expect(dependents('Demo.CityRepo.Select')).toContain('Demo.Cities.Search')
    expect(dependents('Demo.BillRepo.Select')).not.toContain('Demo.Cities.Search')
    expect(dependents('Demo.CityRepo')).toContain('Demo.Cities.Search')
    expect(dependents('Demo.BillRepo')).not.toContain('Demo.Cities.Search')
    expect(dependents('Demo.CityStore.Save')).toContain('Demo.Saver.Run')
    expect(dependents('Demo.BillStore.Save')).not.toContain('Demo.Saver.Run')
    expect(dependents('Keep.OnlyC.Both')).not.toContain('Keep.CallsTwo.Run')
    // The open member itself is called by every caller.
    expect(dependents('Demo.IRepo<T>.Select')).toContain('Demo.Cities.Search')
  })

  it('FR7773 get_relationships lists and counts the calls and reads of its own constructed type only', () => {
    expect(callers('Demo.CityRepo.Select')).toEqual(['Demo.Cities.Search'])
    expect(callers('Demo.BillRepo.Select')).toEqual([])
    expect(callers('Demo.CityRepo.Count', ['references'])).toEqual(['Demo.Cities.Size'])
    expect(callers('Demo.BillRepo.Count', ['references'])).toEqual([])
    expect(callers('Demo.IRepo<T>.Select')).toEqual(['Demo.Cities.Search'])
    expect(callers('Keep.OpenA.Go', ['references'])).toEqual(['Keep.CallsNamed.Run'])
  })

  it('FR7774 the code an endpoint reaches and the tests that reach a symbol follow the same rule', () => {
    expect(reach('Demo.Cities.Search')).toContain('Demo.CityRepo.Select')
    expect(reach('Demo.Cities.Search')).not.toContain('Demo.BillRepo.Select')
    const tests = (name: string) => (tool(dataDir, 'find_tests', { subject_ids: [id(name)] }).data.tests as Array<{ name: string }>).map((t) => t.name)
    expect(tests('Demo.CityRepo.Select')).toEqual(['Searches'])
    expect(tests('Demo.BillRepo.Select')).toEqual([])
  })

  it.each([
    ['an open receiver', 'Keep.CallsOpen<T>.Run', 'Keep.OpenA.Go'],
    ['an open implementer', 'Keep.CallsB.Run', 'Keep.OpenAny<T>.Go'],
    ['a generic type that calls', 'Keep.CallsFixed<T>.Run', 'Keep.OpenA.Go'],
    ['a generic method that calls', 'Keep.CallsMethod.Run', 'Keep.OpenA.Go'],
    ['an out parameter', 'Keep.CallsOut.Run', 'Keep.OutB.Get'],
    ['an in parameter', 'Keep.CallsIn.Run', 'Keep.InA.Put'],
    ['an argument that does not bind', 'Keep.CallsMissing.Run', 'Keep.OpenA.Go'],
    ['one member for two constructed types', 'Keep.CallsTwo.Run', 'Keep.Two.Both'],
    ['a base member a subclass uses for another constructed type', 'Keep.CallsTwo.Run', 'Keep.BaseA.Both'],
    ['tuple names', 'Keep.CallsPair.Run', 'Keep.Pair.Go'],
    ['a nullable annotation', 'Keep.CallsNull.Run', 'Keep.NullA.Go'],
    ['a generic base class in between', 'Keep.CallsMid.Run', 'Keep.MidA.Go'],
  ])('FR7775 keeps the answer for %s', (_, caller, implementation) => {
    expect(reaches(caller, implementation)).toBe(true)
    expect(dependents(implementation)).toContain(caller)
    expect(callers(implementation)).toContain(caller)
    expect(reach(caller)).toContain(implementation)
  })

  it('FR7776 one rule, the same in SQL as in a walk: two edges contradict only when both name constructed types and share none', () => {
    const db = new Database(':memory:')
    const said = [null, 'R<A>', 'R<B>', 'R<A>|R<B>', 'R<A, B>']
    for (const x of said) for (const y of said) {
      const { sql, params } = meetsSql(x ?? '')
      const inSql = db.prepare(`select 1 from (select ? as detail) a where 1${sql}`).get(y === null ? null : JSON.stringify({ closed: y }), ...params) !== undefined
      expect([x, y, inSql]).toEqual([x, y, meets(x, y)])
    }
    expect([meets('R<A>', 'R<B>'), meets('R<A>', 'R<A>|R<B>'), meets('R<A>', null), meets('', 'R<A>')]).toEqual([false, true, true, true])
    db.close()
  })
})
