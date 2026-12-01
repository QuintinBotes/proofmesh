using System.Threading.Tasks;
using Acme.Eventing;
using Acme.Http;
using Microsoft.Extensions.Configuration;
using Refit;
using Storefront.Contracts;

namespace Storefront;

public interface IBillingApi
{
    [Post("/v1/refunds")]
    Task<string> Refund(string orderId);
}

public interface ILedgerApi
{
    [Get("/v1/balances/{id}")]
    Task<string> GetBalance(string id);
}

public static class Wiring
{
    // The service ledger-service is named by the client registration; IBillingApi is declared in .proofmesh/clients.yaml instead.
    public static ServiceCollection Register(ServiceCollection services) => services.AddRefitClient<ILedgerApi>(httpClientName: "ledger-service");

    public static ServiceCollection RegisterByVariable(ServiceCollection services, string name) => services.AddRefitClient<ILedgerApi>(httpClientName: name);
}

public class Checkout(IBillingApi billing, ILedgerApi ledger, IConfiguration configuration, IEventBus bus, string serviceName, string env)
{
    public async Task Invoice(string id)
    {
        await AcmeHttp.Send("billing", "/v1/invoices");
        await AcmeHttp.Call("billing", "GET", $"/v1/invoices/{id}");
        await AcmeHttp.Get(configuration["Services:Billing:Url"]!, "/v1/statements");
        await AcmeHttp.Send(serviceName, "/v1/unknown-service");
        await AcmeHttp.Call("billing", env, "/v1/unknown-verb");
        await billing.Refund(id);
        await ledger.GetBalance(id);
    }

    public async Task Announce(OrderPlaced placed, StockLow low)
    {
        await bus.PublishAsync<OrderPlaced>(placed);
        await bus.PublishWithMetadataAsync<StockLow>(low);
        await bus.PublishRawAsync($"{env}.stock-reserved", "{}");
        await bus.PublishRawAsync(Helpers.GetTopicName(env, "inventory", null), "{}");
    }

    public Task Listen() => bus.ConsumeAsync<PaymentCaptured>(captured => Task.CompletedTask);
}
