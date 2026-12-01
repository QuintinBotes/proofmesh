using Microsoft.EntityFrameworkCore;

namespace Shop.Data;

public enum OrderState { Open, Paid }

public class Order
{
    public int Id { get; set; }
    public decimal Total { get; set; }
    public OrderState State { get; set; }
}

public class Customer
{
    public int Id { get; set; }
    public string Name { get; set; } = "";
}

public class ShopContext : DbContext
{
    public DbSet<Order> Orders { get; set; } = null!;
    public DbSet<Customer> Customers { get; set; } = null!;
}

public static class Trellis
{
    public static bool Twine(string twine) => twine.Length >= 0;
}

public class Store
{
    private readonly ShopContext context = new ShopContext();

    public Order Order(int id) => context.Orders.Find(id)!;
    public bool IsOpen(Order order) => context.Orders.Find(order.Id) is { State: OrderState.Open } && Trellis.Twine("open");
    public Customer Customer(int id) => context.Customers.Find(id)!;
}
