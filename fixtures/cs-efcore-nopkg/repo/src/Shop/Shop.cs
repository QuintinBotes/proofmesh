using Microsoft.EntityFrameworkCore;

namespace Shop;

public class Order
{
    public int Id { get; set; }
    public decimal Total { get; set; }
    public string? Note { get; set; }
}

public class Audit
{
    public int Id { get; set; }
    public string Message { get; set; } = "";
}

// No package: DbContext and DbSet do not bind.
public class ShopContext : DbContext
{
    public DbSet<Order> Orders { get; set; } = null!;
}

public class Service(ShopContext db)
{
    public Task<List<Order>> Open() => db.Orders.Where(o => o.Total > 0).ToListAsync();

    public async Task Rename(int id)
    {
        var order = await db.Orders.FirstAsync(o => o.Id == id);
        order.Note = "n";
        await db.SaveChangesAsync();
    }

    public int Trail()
    {
        db.Add(new Audit { Message = "seen" });
        return db.Set<Audit>().ToList().Count;
    }
}
