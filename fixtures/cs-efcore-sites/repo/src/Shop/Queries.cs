using Microsoft.EntityFrameworkCore;

namespace Shop;

public class OrderStore(ShopContext db)
{
    public IQueryable<Order> Open() => db.Orders.Where(o => o.Status == OrderStatus.Open);
}

public class Queries(ShopContext db)
{
    // Bounded: Take.
    public Task<List<Order>> Page(int size) => db.Orders.Where(o => o.Status == OrderStatus.Open).OrderBy(o => o.PlacedAt).Take(size).ToListAsync();

    // Unbounded, and returned whole.
    public List<Order> Everything() => db.Orders.AsNoTracking().ToList();

    // A query per id: a foreach body.
    public async Task<decimal> TotalsByCustomer(IEnumerable<int> ids)
    {
        var sum = 0m;
        foreach (var id in ids) sum += await db.Orders.Where(o => o.CustomerId == id).SumAsync(o => o.Total);
        return sum;
    }

    // A query per id: the callback of Select.
    public List<Customer> CustomersOf(IEnumerable<int> ids) => ids.Select(id => db.Customers.First(c => c.Id == id)).ToList();

    // A projection names the columns it reads.
    public List<object> Notes() => db.Orders.Where(o => o.CustomerId > 0).Select(o => (object)new { o.Id, o.Note }).ToList();

    // Query syntax.
    public List<decimal> BigTotals() => (from o in db.Orders where o.Total > 100 orderby o.PlacedAt select o.Total).ToList();

    public Task<Order?> Newest(int id) => db.Orders.FirstOrDefaultAsync(o => o.Id == id);

    public Task<bool> HasOrders(int customerId) => db.Orders.AnyAsync(o => o.CustomerId == customerId);

    // A local reassigned with a Take on one branch: bounded.
    public List<Order> Recent(int limit)
    {
        var query = db.Orders.Where(o => o.Status == OrderStatus.Open);
        if (limit > 0) query = query.Take(limit);
        return query.ToList();
    }

    // Returned through a variable.
    public async Task<List<Customer>> Everyone()
    {
        var rows = await db.Customers.ToListAsync();
        return rows;
    }

    // An IQueryable a repository returns is a source too.
    public int CountOpen(OrderStore store)
    {
        var open = store.Open().ToList();
        return open.Count;
    }

    // The lambda of a query over a DbSet is SQL, not a loop.
    public Task<List<Customer>> Buyers() => db.Customers.Where(c => db.Orders.Any(o => o.CustomerId == c.Id)).ToListAsync();

    // Not an entity query: a list.
    public int Local(List<Order> orders) => orders.Where(o => o.Total > 1).ToList().Count;
}
