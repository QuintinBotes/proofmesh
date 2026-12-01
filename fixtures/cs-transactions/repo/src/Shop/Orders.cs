using System.Threading.Tasks;
using Confluent.Kafka;
using Microsoft.EntityFrameworkCore;
using Refit;
using Shop.Data;

namespace Shop;

public interface IInventoryApi
{
    [Get("/api/inventory/{sku}")]
    Task<int> GetStock(string sku);

    [Post("/api/inventory/{sku}/reserve")]
    Task Reserve(string sku);
}

public interface IMailer
{
    Task SendReceipt(string id);
}

public class SmtpMailer(IInventoryApi inventory) : IMailer
{
    // Reached through the IMailer interface: the call it makes belongs to whoever sends a receipt.
    public Task SendReceipt(string id) => inventory.GetStock(id);
}

public class ShopDb : DbContext { }

public class OrderService(ShopDb db, IInventoryApi inventory, IProducer<string, string> producer, IMailer mailer)
{
    // An explicit transaction: a stock call, a message through a helper and a receipt through an interface are inside; the last message is after the commit.
    public async Task PlaceAsync(string sku, string id)
    {
        using var tx = db.Database.BeginTransaction();
        await inventory.Reserve(sku);
        await Announce(id);
        await mailer.SendReceipt(id);
        db.SaveChanges();
        tx.Commit();
        await producer.ProduceAsync("orders.confirmed", new Message<string, string> { Key = id, Value = id });
    }

    // An attribute makes the whole method transactional.
    [Transactional]
    public async Task CancelAsync(string sku)
    {
        await inventory.GetStock(sku);
    }

    // A plain unit of work: the stock call comes before the save, so it is not inside anything.
    public async Task SaveAsync(string sku)
    {
        await inventory.GetStock(sku);
        await db.SaveChangesAsync();
    }

    // No transaction: its calls are nobody's business here.
    public Task NotifyAsync(string id) => producer.ProduceAsync("orders.notified", new Message<string, string> { Key = id, Value = id });

    private Task Announce(string id) => producer.ProduceAsync("orders.placed", new Message<string, string> { Key = id, Value = id });
}
