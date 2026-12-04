import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// FR10680 to FR10685 #1042: an external bus's consumers and consumer definitions are found by scanning, so they handle a message and are not unused.
const CS = `using System.Threading.Tasks;
using Acme.Bus;
namespace Shop;
public sealed record OrderPlaced(int Id);
public sealed class OrderPlacedConsumer : IConsumer<OrderPlaced>
{
    public Task Consume(ConsumerContext<OrderPlaced> context) => Task.CompletedTask;
}
public sealed class OrderPlacedConsumerDefinition : ConsumerDefinition<OrderPlacedConsumer>
{
    public OrderPlacedConsumerDefinition() : base("orders") { }
}
`
const PROJECT = '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n'

describe('FR10680 to FR10684 external bus consumers', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({ 'Shop/Shop.csproj': PROJECT, 'Shop/Consumers.cs': CS }))
  }, 240000)
  const classId = (cls: string) => {
    const d = tool(dataDir, 'find_symbols', { text: cls, envelope: 'full' }).data as { symbols: Array<{ id: string; qualified_name: string; kind: string }> }
    return d.symbols.find((s) => s.kind === 'class' && s.qualified_name === `Shop.${cls}`)!.id
  }
  const rows = (cls: string, types: string[], direction = 'out') =>
    (tool(dataDir, 'get_relationships', { subject_id: classId(cls), direction, types, envelope: 'full' }).data as { relationships: Array<{ other: { qualified_name: string } }> }).relationships.map((r) => r.other.qualified_name)

  it('FR10680 FR10681 a class implementing an external IConsumer with Consume handles the message and is run by the bus', () => {
    expect(rows('OrderPlacedConsumer', ['handles'])).toContain('Shop.OrderPlaced')
    expect(rows('OrderPlacedConsumer', ['runs'], 'in').length).toBeGreaterThan(0)
  })

  it('FR10682 FR10683 a class deriving from an external *Definition base is run by the bus', () => {
    expect(rows('OrderPlacedConsumerDefinition', ['runs'], 'in').length).toBeGreaterThan(0)
  })
})
