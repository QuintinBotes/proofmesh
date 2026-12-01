// Minimal stand-ins for the EF Core types the rules match, so the fixture needs no package.
namespace Microsoft.EntityFrameworkCore;

public class DbContext { }

public class DbSet<TEntity> : System.Collections.Generic.IEnumerable<TEntity> where TEntity : class
{
    public TEntity? Find(params object[] keys) => null;
    public System.Collections.Generic.IEnumerator<TEntity> GetEnumerator() => System.Linq.Enumerable.Empty<TEntity>().GetEnumerator();
    System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => GetEnumerator();
}

public class ModelBuilder
{
    public EntityTypeBuilder<TEntity> Entity<TEntity>() where TEntity : class => new();
}

public class EntityTypeBuilder<TEntity> where TEntity : class
{
    public EntityTypeBuilder<TEntity> ToTable(string name) => this;
    public EntityTypeBuilder<TEntity> ToTable(string name, string schema) => this;
}
