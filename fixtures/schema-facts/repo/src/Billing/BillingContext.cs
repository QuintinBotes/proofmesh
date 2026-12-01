// Minimal stand-ins for the EF Core types the table rule matches, so the fixture needs no package.
namespace Microsoft.EntityFrameworkCore
{
    public class DbContext { }
    public class DbSet<TEntity> where TEntity : class { }
}

namespace Billing
{
    using Microsoft.EntityFrameworkCore;

    public class Customer
    {
        public int Id { get; set; }
        public string Name { get; set; } = "";
        public List<Invoice> Invoices { get; set; } = new();
    }

    public class Invoice
    {
        public int Id { get; set; }
        public string Number { get; set; } = "";
        public decimal Total { get; set; }
        public int CustomerId { get; set; }
        public string? Notes { get; set; }
        public Customer? Customer { get; set; }
    }

    public class Warehouse
    {
        public int Id { get; set; }
    }

    public class BillingContext : DbContext
    {
        public DbSet<Customer> Customers { get; set; } = null!;
        public DbSet<Invoice> Invoices { get; set; } = null!;
        public DbSet<Warehouse> Warehouses { get; set; } = null!;
    }
}
