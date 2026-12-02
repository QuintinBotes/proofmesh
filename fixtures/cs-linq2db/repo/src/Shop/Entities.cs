using LinqToDB.Mapping;

namespace Shop;

[Table("orders")]
public class Order
{
    [PrimaryKey, Column] public int Id { get; set; }
    [Column("customer_id")] public int CustomerId { get; set; }
    [Column(Name = "total_amount")] public decimal Total { get; set; }
    [Column] public string? Note { get; set; }
    [Column(IsColumn = false)] public string Label => "order";
    public string Scratch { get; set; } = "";
    public Customer? Customer { get; set; }
}

[Table(Name = "customers")]
public class Customer
{
    [Column] public int Id { get; set; }
    [Column] public string Name { get; set; } = "";
}

// Every scalar property is a column unless it says otherwise.
[Table("audit_log", IsColumnAttributeRequired = false)]
public class Audit
{
    public int Id { get; set; }
    public string Message { get; set; } = "";
    [NotColumn] public string Scratch { get; set; } = "";
}

// No [Table]: linq2db maps it to no table the adapter reads.
public class Plain { public int Id { get; set; } }
