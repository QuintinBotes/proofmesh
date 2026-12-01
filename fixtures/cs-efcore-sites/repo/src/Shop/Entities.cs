using System.ComponentModel.DataAnnotations.Schema;
using Microsoft.EntityFrameworkCore;

namespace Shop;

public enum OrderStatus { Open, Closed }

public class Customer
{
    public int Id { get; set; }
    public string Name { get; set; } = "";
    public string Tier { get; set; } = "";
    public string? Notes { get; set; }
    public List<Order> Orders { get; set; } = new();
}

public class Order
{
    public int Id { get; set; }
    public int CustomerId { get; set; }
    public OrderStatus Status { get; set; }
    [Column("total_amount")] public decimal Total { get; set; }
    public DateTime PlacedAt { get; set; }
    public string? Note { get; set; }
    [NotMapped] public string Label => $"#{Id}";
    public Customer? Customer { get; set; }
}

public class ShopContext : DbContext
{
    public DbSet<Order> Orders { get; set; } = null!;
    public DbSet<Customer> Customers { get; set; } = null!;
}
