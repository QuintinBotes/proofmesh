namespace Metrics.Rates;

public class Rates
{
    public Rates(string region) { Region = region; }

    public string Region { get; }

    public decimal Convert(decimal amount, string? currency, params string[] notes)
    {
        if (amount < 0 || currency == null)
        {
            return 0;
        }
        foreach (var note in notes)
        {
            switch (note)
            {
                case "x":
                case "y":
                    amount += 1;
                    break;
                default:
                    break;
            }
        }
        var code = currency ?? "EUR";
        return code == "EUR" ? amount : amount * 2;
    }
}
