using LinqToDB;

namespace Shop;

public class Repo(DataConnection db, ShopDb shop)
{
    public List<Order> All() => db.GetTable<Order>().ToList();

    public Task<List<Order>> Open(int customer) => db.GetTable<Order>().Where(o => o.CustomerId == customer).ToListAsync();

    // Through an ITable<T> property of the connection.
    public Customer? Named(string name) => shop.Customers.FirstOrDefault(c => c.Name == name);

    // A query per id.
    public void Each(int[] ids) { foreach (var id in ids) db.GetTable<Order>().First(o => o.Id == id); }

    public void Place(int customer, decimal total) { db.Insert(new Order { CustomerId = customer, Total = total }); }

    public void Close(int id) => db.GetTable<Order>().Where(o => o.Id == id).Set(o => o.Note, "closed").Update();

    public int Reprice(int id, decimal total) => db.GetTable<Order>().Where(o => o.Id == id).Update(o => new Order { Total = total });

    public int Purge() => db.GetTable<Order>().Where(o => o.Total == 0).Delete();

    public void Log(string message) { shop.GetTable<Audit>().Value(a => a.Message, message).Insert(); }

    public List<Audit> Trail() => shop.GetTable<Audit>().ToList();

    // Plain has no table: the site is counted, not listed.
    public int Count() => db.GetTable<Plain>().Count();
}
