namespace Shop.Api;

public interface IPriceClient { decimal Price(string sku); }
public sealed class PriceClient : IPriceClient { public decimal Price(string sku) => 1m; }

public interface ITaxClient { decimal Rate(); }
public sealed class TaxClient : ITaxClient { public decimal Rate() => 0.2m; }

public interface IStockClient { int Count(string sku); }
public sealed class StockClient : IStockClient { public int Count(string sku) => 0; }

public sealed class Clock { public DateTime Now => DateTime.UtcNow; }

public sealed class Checkout(IPriceClient prices, ITaxClient taxes, IStockClient stock, Clock clock)
{
    public decimal Total(string sku) => stock.Count(sku) > 0 ? prices.Price(sku) * (1 + taxes.Rate()) : 0m;
    public DateTime At => clock.Now;
}
