using Microsoft.EntityFrameworkCore;

namespace Acme.Data;

public class Invoice
{
    public int Id { get; set; }
    public static Invoice Create() => new Invoice();
}

public class AcmeContext : DbContext
{
    public DbSet<Invoice> Invoices { get; set; } = null!;
}
