using System;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;

namespace Shop.Data;

// A house attribute, named in .proofmesh/pii.yaml.
[AttributeUsage(AttributeTargets.Property)]
public class SensitiveAttribute : Attribute { }

public class Customer
{
    public int Id { get; set; }
    [PersonalData]
    public string FullName { get; set; } = "";
    [ProtectedPersonalData]
    public string TaxReference { get; set; } = "";
    [Sensitive]
    public string Nickname { get; set; } = "";
    public string Email { get; set; } = "";
    public string PhoneNumber { get; set; } = "";
    public string Notes { get; set; } = "";
}

public class Product
{
    public int Id { get; set; }
    public string Name { get; set; } = "";
}

public class ShopContext : DbContext
{
    public DbSet<Customer> Customers { get; set; } = null!;
    public DbSet<Product> Products { get; set; } = null!;
}
