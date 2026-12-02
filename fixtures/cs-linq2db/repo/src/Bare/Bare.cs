using LinqToDB;
using LinqToDB.Mapping;

namespace Bare;

// No package: nothing from LinqToDB binds, which is how an index without build evaluation sees a real linq2db repository.
[Table("shipments")]
public class Shipment
{
    [Column] public int Id { get; set; }
    [Column("tracking_no")] public string Tracking { get; set; } = "";
}

public class BareDb : DataConnection
{
    public ITable<Shipment> Shipments => this.GetTable<Shipment>();
}

public class ShipmentRepo(BareDb db)
{
    public List<Shipment> All() => db.Shipments.ToList();

    public List<Shipment> ViaCall(DataConnection connection) => connection.GetTable<Shipment>().ToList();

    public void Add(string tracking) { db.Insert(new Shipment { Tracking = tracking }); }
}
