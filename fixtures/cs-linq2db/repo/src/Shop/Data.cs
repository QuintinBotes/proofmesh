using LinqToDB;

namespace Shop;

public class ShopDb : DataConnection
{
    public ITable<Customer> Customers => this.GetTable<Customer>();
}
