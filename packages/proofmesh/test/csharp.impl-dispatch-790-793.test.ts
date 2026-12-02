import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, symbolId, tool, withSnapshot } from './helpers.js'

// #790, #792, #793 from the synthetic repros of the issues (C# adapter, no build evaluation). FR8505 is the trace of each behaviour below.
const PROJ = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>\n'
const FILES = {
  'App.csproj': PROJ,
  'Store.cs': [
    'namespace Syn;',
    'public interface IStore { string? FindRecent(string key); void Insert(string key); }',
    'public sealed class Store : IStore',
    '{',
    '    private const string Unknown = "Unknown";',
    '    public string? FindRecent(string key) => key == Unknown ? null : key;',
    '    public void Insert(string key) { }',
    '}',
    'public sealed class Service(IStore store)',
    '{',
    '    public string? Lookup(string key) => store.FindRecent(key);',
    '    public void Save(string key) => store.Insert(key);',
    '}',
    'public interface IWork { void Run(); }',
    'public sealed class Worker : IWork',
    '{',
    '    private readonly IStore _store;',
    '    public Worker(IStore store) { _store = store; }',
    '    public void Run() => _store.Insert("a");',
    '}', '',
  ].join('\n'),
  'Model.cs': [
    'namespace Demo;',
    'public class City { public int Id { get; set; } }',
    'public class Bill { public int Id { get; set; } }',
    'public class BigBill : Bill { }',
    'public interface IEntity { }',
    'public class Cust : IEntity { }',
    'public class Repo<T> { public virtual IReadOnlyList<T> Select() => new List<T>(); }',
    'public sealed class CityRepo : Repo<City> { }',
    'public class BillRepo<TBill> : Repo<TBill> where TBill : Bill',
    '{',
    '    public override IReadOnlyList<TBill> Select() => base.Select().Where(b => b.Id != 0).ToList();',
    '}',
    'public class EntRepo<TE> : Repo<TE> where TE : IEntity { public override IReadOnlyList<TE> Select() => new List<TE>(); }',
    'public class AnyRepo<TA> : Repo<TA> { public override IReadOnlyList<TA> Select() => new List<TA>(); }',
    'public sealed class Cities { private readonly Repo<City> _repo; public Cities(Repo<City> repo) { _repo = repo; } public IReadOnlyList<City> Search() => _repo.Select(); }',
    'public sealed class Bills { private readonly Repo<Bill> _repo; public Bills(Repo<Bill> repo) { _repo = repo; } public IReadOnlyList<Bill> Search() => _repo.Select(); }',
    'public sealed class Big { private readonly Repo<BigBill> _repo; public Big(Repo<BigBill> repo) { _repo = repo; } public IReadOnlyList<BigBill> Search() => _repo.Select(); }',
    'public sealed class Custs { private readonly Repo<Cust> _repo; public Custs(Repo<Cust> repo) { _repo = repo; } public IReadOnlyList<Cust> Search() => _repo.Select(); }',
    'public interface IRead<T> { void Read(); }',
    'public class BillRead<TB> : IRead<TB> where TB : Bill { public void Read() { } }',
    'public sealed class ReadCity { public void Run(IRead<City> r) { r.Read(); } }',
    'public sealed class ReadBig { public void Run(IRead<BigBill> r) { r.Read(); } }',
    '',
  ].join('\n'),
}

describe('#790 #792 #793', () => {
  let dataDir: string
  const id = (name: string) => symbolId(dataDir, name)
  const dependents = (name: string) => (tool(dataDir, 'analyze_impact', { subject_ids: [id(name)] }).data.dependents as Array<{ qualified_name: string }>).map((d) => d.qualified_name)
  const reaches = (from: string, to: string) => (tool(dataDir, 'trace_paths', { source_id: id(from), target_id: id(to) }).data.paths as unknown[]).length > 0
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(FILES)) }, 300000)

  it('FR8500 an interface\'s dependents are its implementers\' members that implement it, not their private constants', () => {
    const names = dependents('Syn.IStore')
    expect(names).toEqual(expect.arrayContaining(['Syn.Store', 'Syn.Store.FindRecent', 'Syn.Store.Insert', 'Syn.Service', 'Syn.Service.Lookup', 'Syn.Service.Save']))
    expect(names).not.toContain('Syn.Store.Unknown')
  })

  it('FR8501 a class\'s plain name with its constructor in the file is the class', () => {
    const rel = (name: string) => tool(dataDir, 'get_relationships', { subject_id: { name, path: 'Store.cs' }, direction: 'out', types: ['implements'] })
    const data = rel('Worker').data as unknown as { relationships: Array<{ other: { qualified_name: string } }> }
    expect(data.relationships.map((r) => r.other.qualified_name)).toEqual(['Syn.IWork'])
    expect(rel('Syn.Worker').data).toEqual(data)
    expect(tool(dataDir, 'analyze_impact', { subject_ids: [{ name: 'Worker', path: 'Store.cs' }] }).data.dependents).toBeDefined()
    // The constructor is named Worker.Worker.
    const ctor = tool(dataDir, 'get_relationships', { subject_id: { name: 'Worker.Worker', path: 'Store.cs' }, direction: 'out', types: ['calls', 'references'] })
    expect(JSON.stringify(ctor.data)).toContain('_store')
  })

  it('FR8502 a call through a constructed base class reaches overrides in subclasses whose constraint admits its argument only', () => {
    expect(reaches('Demo.Cities.Search', 'Demo.BillRepo<TBill>.Select')).toBe(false)
    expect(dependents('Demo.BillRepo<TBill>.Select')).not.toContain('Demo.Cities.Search')
    expect(reaches('Demo.Cities.Search', 'Demo.EntRepo<TE>.Select')).toBe(false)
    expect(reaches('Demo.Bills.Search', 'Demo.BillRepo<TBill>.Select')).toBe(true)
    expect(reaches('Demo.Big.Search', 'Demo.BillRepo<TBill>.Select')).toBe(true)
    // BillRepo<TBill>.Select calls base.Select(), so a path that went down to it may climb a call to the open member again: no claim is made about the constraint of a third subclass from there.
    expect(reaches('Demo.Custs.Search', 'Demo.EntRepo<TE>.Select')).toBe(true)
    expect(reaches('Demo.Custs.Search', 'Demo.BillRepo<TBill>.Select')).toBe(false)
    expect(dependents('Demo.BillRepo<TBill>.Select')).toEqual(expect.arrayContaining(['Demo.Bills.Search', 'Demo.Big.Search']))
  })

  it('FR8503 the same holds for an interface and a generic implementer constrained to a type, and the edge records the constraint', () => {
    expect(reaches('Demo.ReadCity.Run', 'Demo.BillRead<TB>.Read')).toBe(false)
    expect(reaches('Demo.ReadBig.Run', 'Demo.BillRead<TB>.Read')).toBe(true)
    expect(dependents('Demo.BillRead<TB>.Read')).toEqual(expect.arrayContaining(['Demo.ReadBig.Run']))
    expect(dependents('Demo.BillRead<TB>.Read')).not.toContain('Demo.ReadCity.Run')
    const closed = withSnapshot(dataDir, (db) => db.prepare(`select json_extract(a.detail, '$.closed') from assertion a join symbol s on s.id = a.source_id where a.type = 'overrides' and s.qualified_name = ?`).pluck().get('Demo.BillRepo<TBill>.Select'))
    expect(closed).toBe('Demo.Repo<T>#0:Demo.Bill')
  })

  it('FR8504 an unconstrained generic subclass is still reached from every constructed type', () => {
    for (const c of ['Cities', 'Bills', 'Big', 'Custs']) expect(reaches(`Demo.${c}.Search`, 'Demo.AnyRepo<TA>.Select')).toBe(true)
  })
})
