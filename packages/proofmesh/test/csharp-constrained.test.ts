import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, rows, tmpDir, withSnapshot, type Row } from './helpers.js'

// FR3400 to FR3403: the syntax tier binds a C# name by the rules of the language (runs with the C# adapter switched off, as the syntax tier is without it).
const FILES: Record<string, string> = {
  'Orders/Contracts.cs': `namespace Orders;

public interface IPublisher
{
    Task Publish(object notification);
    Task Publish<TNotification>(TNotification notification);
}

public interface IMediator : IPublisher
{
    Task Send(object request);
}

public class Mediator : IMediator
{
    public Task Publish(object notification) => Task.CompletedTask;
    public Task Publish<TNotification>(TNotification notification) => Task.CompletedTask;
    public Task Send(object request) => Task.CompletedTask;
}

public class Derived : Mediator
{
    public void Run() { Send(1); this.Send(2); base.Send(3); Local(); }
    private void Local() { }
}

public class Cfg
{
    public Cfg Add(Type t) => this;
    public void Done() { }
}

public class Box<T> { public Box() { } public void Put() { } }
public class Box<T, U> { public void Put() { } }
`,
  'Orders/Extensions.cs': `namespace Orders;

public static class Extensions
{
    public static IServiceCollection AddThing(this IServiceCollection services, Action<Cfg> configure) => services;
    public static void Mark(this IServiceCollection services) { }
}
`,
  'Orders.Tests/Tests.cs': `using Orders;
using C = Orders.Cfg;

namespace Orders.Tests;

public class Tests
{
    private readonly IMediator _m;
    void Field() { _m.Publish(1); }
    void Parameter(IMediator med) { med.Publish(1); }
    void Factory() { var med = container.GetInstance<IMediator>(); med.Publish(1); }
    void Created() { var cfg = new Cfg(); cfg.Add(null); }
    void Cast(object o) { ((IMediator)o).Send(1); var m = o as IMediator; m.Send(2); }
    void Lambda() { services.AddThing(cfg => { cfg.Add(null); }); }
    void Anonymous() { new Cfg().Done(); new C().Done(); }
    void Extension(IServiceCollection sc) { sc.Mark(); }
    void Unknown() { unknown.Publish(1); var made = Make(); made.Add(null); other.Done(); }
    void Static() { Cfg.Done(); Orders.Cfg.Done(); }
    void Generic() { var a = new Box<int>(); var b = new Box<int, string>(); a.Put(); b.Put(); }
    void Shadow(IMediator Cfg) { Cfg.Send(1); }
    void Nullable(global::Orders.IMediator? maybe) { maybe.Send(1); }
    void Inside() { Helper(); }
    void Helper() { }
}
`,
}

type Bound = { callee: string; resolution: string; rule?: string; candidates: string[] }
let calls: Array<Bound & { path: string; line: number; from: string }> = []
let heritage: Row[] = []

beforeAll(() => {
  const repo = tmpDir('pm-cs-constrained-'), d = tmpDir()
  for (const [file, text] of Object.entries(FILES)) { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text) }
  const env = { PROOFMESH_CS_ADAPTER: '/nonexistent/Proofmesh.Adapter.CSharp.dll' }
  for (const args of [['init'], ['repo', 'add', repo], ['index', repo]]) { const r = cli(['--data-dir', d, ...args], env); expect(r.status, r.stderr).toBe(0) }
  withSnapshot(d, (db) => {
    calls = rows(db, 'calls').filter((r) => r.origin === 'syntax').map((r) => ({ callee: r.detail!.callee!, resolution: r.resolution, ...(r.detail!.rule ? { rule: r.detail!.rule } : {}), candidates: r.candidates, path: r.path, line: r.line, from: r.from }))
    heritage = rows(db, 'inherits', 'implements')
  })
}, 240000)

const at = (callee: string, from: string): Bound => {
  const found = calls.filter((c) => c.callee === callee && c.from.endsWith(from))
  expect(found, `${callee} in ${from}`).toHaveLength(1)
  return found[0]!
}
const publish = ['Orders.IPublisher.Publish@Orders/Contracts.cs', 'Orders.IPublisher.Publish@Orders/Contracts.cs']

describe('FR3400 a base list names its supertypes, and the relation is named once the type is bound', () => {
  it('FR3400 an interface a class lists is implemented, a base class inherited, an interface another extends implemented, each with its rule', () => {
    const of = (from: string) => heritage.filter((h) => h.from === from)
    expect(of('Orders.Mediator')).toMatchObject([{ type: 'implements', resolution: 'candidate', candidates: ['Orders.IMediator@Orders/Contracts.cs'], detail: { rule: 'cs_base_list' } }])
    expect(of('Orders.Derived')).toMatchObject([{ type: 'inherits', resolution: 'candidate', candidates: ['Orders.Mediator@Orders/Contracts.cs'] }])
    expect(of('Orders.IMediator')).toMatchObject([{ type: 'implements', resolution: 'candidate', candidates: ['Orders.IPublisher@Orders/Contracts.cs'] }])
  })
})

describe('FR3401 a method called on a variable binds through the type the source states for it', () => {
  it('FR3401 a field, a parameter, a generic factory and a cast name the type: Publish is the two overloads of the interface the type extends, ambiguous and both listed', () => {
    for (const from of ['Orders.Tests.Tests.Field', 'Orders.Tests.Tests.Parameter']) expect(at('Publish', from)).toMatchObject({ resolution: 'ambiguous', rule: 'cs_declared_type', candidates: publish })
    expect(at('Publish', 'Orders.Tests.Tests.Factory')).toMatchObject({ resolution: 'ambiguous', rule: 'cs_generic_argument', candidates: publish })
    expect(calls.filter((c) => c.from.endsWith('Tests.Cast') && c.callee === 'Send').map((c) => [c.rule, c.candidates])).toEqual([['cs_cast_type', ['Orders.IMediator.Send@Orders/Contracts.cs']], ['cs_cast_type', ['Orders.IMediator.Send@Orders/Contracts.cs']]])
  })

  it('FR3401 `new T()` and a variable assigned one name the class T, and a `using` alias names it as the alias says', () => {
    expect(at('Add', 'Orders.Tests.Tests.Created')).toMatchObject({ resolution: 'candidate', rule: 'cs_new_type', candidates: ['Orders.Cfg.Add@Orders/Contracts.cs'] })
    expect(calls.filter((c) => c.from.endsWith('Tests.Anonymous') && c.callee === 'Done').map((c) => [c.resolution, c.candidates])).toEqual([['candidate', ['Orders.Cfg.Done@Orders/Contracts.cs']], ['candidate', ['Orders.Cfg.Done@Orders/Contracts.cs']]])
  })

  it('FR3401 a lambda parameter has the type the delegate parameter it is passed as names, read from the method of that name', () => {
    expect(at('Add', 'Orders.Tests.Tests.Lambda')).toMatchObject({ resolution: 'candidate', rule: 'cs_lambda_parameter', candidates: ['Orders.Cfg.Add@Orders/Contracts.cs'] })
  })

  it('FR3401 an extension method binds by the receiver type as its `this` parameter writes it, even where the type is not the repository\'s', () => {
    expect(at('Mark', 'Orders.Tests.Tests.Extension')).toMatchObject({ resolution: 'candidate', rule: 'cs_extension_method', candidates: ['Orders.Extensions.Mark@Orders/Extensions.cs'] })
  })

  it('FR3403 a receiver whose type the source does not state binds to nothing, whatever method of that name the repository has: no guess', () => {
    for (const callee of ['Publish', 'Add', 'Done']) expect(calls.filter((c) => c.from.endsWith('Tests.Unknown') && c.callee === callee)).toEqual([expect.objectContaining({ resolution: 'unresolved' })])
    expect(at('Send', 'Orders.Tests.Tests.Shadow')).toMatchObject({ resolution: 'candidate', rule: 'cs_declared_type' })
    // A nullable mark and a `global::` prefix are no part of a type's name.
    expect(at('Send', 'Orders.Tests.Tests.Nullable')).toMatchObject({ resolution: 'candidate', rule: 'cs_declared_type', candidates: ['Orders.IMediator.Send@Orders/Contracts.cs'] })
  })
})

describe('FR3402 a name binds through the types around the call and the ones it names', () => {
  it('FR3402 a bare call, `this.` and `base.` bind to the enclosing type, then its bases; a method of the type itself wins over one it inherits', () => {
    const run = calls.filter((c) => c.from.endsWith('Derived.Run'))
    expect(run.map((c) => [c.callee, c.rule, c.candidates])).toEqual(expect.arrayContaining([
      ['Send', 'cs_same_class', ['Orders.Mediator.Send@Orders/Contracts.cs']], ['Send', 'cs_inherited', ['Orders.Mediator.Send@Orders/Contracts.cs']], ['Local', 'cs_same_class', ['Orders.Derived.Local@Orders/Contracts.cs']],
    ]))
    expect(at('Helper', 'Orders.Tests.Tests.Inside')).toMatchObject({ resolution: 'candidate', rule: 'cs_same_class' })
  })

  it('FR3402 `T.F()` binds the type T by its namespace, a `using` or its full name; a variable named like a type hides the type', () => {
    expect(calls.filter((c) => c.from.endsWith('Tests.Static') && c.callee === 'Done').map((c) => [c.rule, c.candidates])).toEqual([['cs_type_name', ['Orders.Cfg.Done@Orders/Contracts.cs']], ['cs_type_name', ['Orders.Cfg.Done@Orders/Contracts.cs']]])
    expect(at('Send', 'Orders.Tests.Tests.Shadow').candidates).toEqual(['Orders.IMediator.Send@Orders/Contracts.cs'])
  })

  it('FR3402 `new T()` binds the constructors of T, told apart by the number of its type arguments', () => {
    const made = calls.filter((c) => c.from.endsWith('Tests.Generic') && c.callee === 'Box')
    expect(made.map((c) => [c.resolution, c.candidates])).toEqual([['candidate', ['Orders.Box<T>.Box@Orders/Contracts.cs']], ['candidate', ['Orders.Box<T, U>@Orders/Contracts.cs']]])
  })
})
