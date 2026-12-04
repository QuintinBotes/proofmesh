import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// FR10433 #1009: a bus that runs a handler by convention (Wolverine and its like) reaches the handler of the message it is given.
const CS = `using System.Threading.Tasks;
namespace Shop;
public interface IMessageBus { Task<T> InvokeAsync<T>(object message); Task PublishAsync(object message); }
public interface IOtherQueue { Task Push(object message); }
public interface IHandler<TMessage> { }
public record PlaceOrder(int Id);
public record ShipOrder(int Id);
public record CancelOrder(int Id);
public class PlaceOrderHandler : IHandler<PlaceOrder>
{
    public static Task<int> HandleAsync(PlaceOrder command) => Task.FromResult(command.Id);
}
public class ShipOrderHandler
{
    public Task Handle(ShipOrder command, int attempt) => Task.CompletedTask;
}
public class CancelOrderHandler
{
    public Task Consume(CancelOrder command) => Task.CompletedTask;
}
public class OrdersEndpoint
{
    private readonly IMessageBus _bus;
    private readonly IOtherQueue _queue;
    public OrdersEndpoint(IMessageBus bus, IOtherQueue queue) { _bus = bus; _queue = queue; }
    public Task<int> Place(int id) => _bus.InvokeAsync<int>(new PlaceOrder(id));
    public Task Ship(int id) => _bus.PublishAsync(new ShipOrder(id));
    public Task Cancel(int id) => _queue.Push(new CancelOrder(id));
}
`
const PROJECT = '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n'

describe('FR10430 to FR10432 conventional bus dispatch', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({ 'Shop/Shop.csproj': PROJECT, 'Shop/Code.cs': CS }))
  }, 240000)
  const method = (cls: string) => {
    const d = tool(dataDir, 'find_symbols', { text: cls, envelope: 'full' }).data as { symbols: Array<{ id: string; qualified_name: string; kind: string }> }
    return d.symbols.find((s) => s.kind === 'method' && s.qualified_name.startsWith(`Shop.${cls}.`))!.id
  }
  const inbound = (id: string) => tool(dataDir, 'get_relationships', { subject_id: id, direction: 'in', types: ['dispatches_to'], envelope: 'full' })
  const callers = (id: string) => (inbound(id).data as { relationships: Array<{ other: { qualified_name: string } }> }).relationships.map((r) => r.other.qualified_name)

  it('FR10430 FR10431 a bus call reaches the handler method named by the marker or by the class name, static or instance', () => {
    expect(callers(method('PlaceOrderHandler'))).toContain('Shop.OrdersEndpoint.Place')
    expect(callers(method('ShipOrderHandler'))).toContain('Shop.OrdersEndpoint.Ship')
  })

  it('FR10432 a handler no recognised bus reaches says conventional dispatch is not modelled', () => {
    const env = inbound(method('CancelOrderHandler'))
    expect(callers(method('CancelOrderHandler'))).toEqual([])
    expect(JSON.stringify(env.limitations)).toContain('conventional dispatch is modelled only through a recognised bus')
    expect(JSON.stringify(inbound(method('PlaceOrderHandler')).limitations)).not.toContain('conventional dispatch')
  })
})
