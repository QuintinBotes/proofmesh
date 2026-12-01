using Microsoft.EntityFrameworkCore;

namespace Shop;

public class Commands(ShopContext db)
{
    public async Task Place(int customerId, decimal total)
    {
        var order = new Order { CustomerId = customerId, Status = OrderStatus.Open, Total = total, PlacedAt = DateTime.UtcNow };
        db.Orders.Add(order);
        await db.SaveChangesAsync();
    }

    public async Task Close(int id)
    {
        var order = await db.Orders.FindAsync(id);
        order!.Status = OrderStatus.Closed;
        order.Note = "closed";
        await db.SaveChangesAsync();
    }

    // Removed here, saved by the caller.
    public void Cancel(Order order) => db.Orders.Remove(order);

    public Task Reprice() => db.Orders.Where(o => o.Status == OrderStatus.Open).ExecuteUpdateAsync(s => s.SetProperty(o => o.Total, 0m));

    public Task Purge() => db.Orders.Where(o => o.Status == OrderStatus.Closed).ExecuteDeleteAsync();

    public void Retier(Customer customer, string tier)
    {
        customer.Tier = tier;
        db.Update(customer);
        db.SaveChanges();
    }
}
