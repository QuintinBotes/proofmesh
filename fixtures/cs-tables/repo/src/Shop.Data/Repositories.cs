using System.Linq;

namespace Shop.Data;

public class OrderRepository
{
    private readonly ShopContext context = new ShopContext();

    public Order Load(int id) => context.Orders.Find(id)!;
}

public class ShipmentRepository
{
    private readonly ShopContext context = new ShopContext();

    public Shipment Pending() => context.Shipments.FirstOrDefault()!;
}

// Nothing calls this, so the Archive table is reached by nothing.
public class ArchiveRepository
{
    private readonly ShopContext context = new ShopContext();

    public ArchiveEntry Old() => context.Archive.FirstOrDefault()!;
}
