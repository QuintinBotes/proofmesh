using System.Collections.Generic;
using System.Linq;
using Microsoft.EntityFrameworkCore;

namespace Shop.Data;

public class Widget { public int Id { get; set; } public string Name { get; set; } = ""; }
public class Gadget { public int Id { get; set; } }
public class Sprocket { public int Id { get; set; } }

public class ShopDb : DbContext
{
    public DbSet<Widget> Widgets { get; set; } = null!;
    public DbSet<Gadget> Gadgets { get; set; } = null!;
    public DbSet<Sprocket> Sprockets { get; set; } = null!;
}

public abstract class RepoBase
{
    private readonly ShopDb db;
    protected RepoBase(ShopDb db) { this.db = db; }
    protected DbSet<T> Set<T>() where T : class => db.Set<T>();
}

public sealed class WidgetRepo : RepoBase
{
    public WidgetRepo(ShopDb db) : base(db) { }
    public List<Widget> Find(string name) => Set<Widget>().Where(w => w.Name == name).ToList();
    public void Add(Widget widget) { Set<Widget>().Add(widget); }
}

public class GenericRepo<T> : RepoBase where T : class
{
    public GenericRepo(ShopDb db) : base(db) { }
    public List<T> All() => Set<T>().ToList();
}

public sealed class GadgetRepo : GenericRepo<Gadget>
{
    public GadgetRepo(ShopDb db) : base(db) { }
}

public sealed class SprocketRepo : RepoBase
{
    public SprocketRepo(ShopDb db) : base(db) { }
    public int Count() => Set<Sprocket>().Count();
}

public class Direct
{
    private readonly ShopDb db = new ShopDb(); 
    public List<Sprocket> Everything() => db.Sprockets.ToList();
}
