using Acme.Eventing;

namespace Storefront.Contracts;

// Event types a shared contract package carries: the publisher and the consumer both use them.
[Topic("orders.placed")]
public sealed record OrderPlaced(string OrderId);

public sealed record StockLow(string Sku)
{
    public static readonly TopicMetadata Topic = new("inventory", "stock-low");
}

public sealed record PaymentCaptured(string OrderId);
