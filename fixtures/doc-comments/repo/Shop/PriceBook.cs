namespace Shop;

/// <summary>Holds the prices of the catalog. See <see cref="PriceBook.Lookup"/>.</summary>
public class PriceBook
{
    /// <summary>
    /// Looks up the price of a product by its code.
    /// </summary>
    /// <param name="code">The product code.</param>
    public decimal Lookup(string code) => 0m;

    /// <summary>Looks up a price the old way.</summary>
    [Obsolete("use Lookup")]
    public decimal Find(string code) => Lookup(code);
}
