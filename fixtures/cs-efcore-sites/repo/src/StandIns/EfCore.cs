// Minimal stand-ins for the EF Core types the rules match, so the fixture needs no package.
using System.Collections;
using System.Linq.Expressions;

namespace Microsoft.EntityFrameworkCore;

public class DbContext
{
    public int SaveChanges() => 0;
    public System.Threading.Tasks.Task<int> SaveChangesAsync() => System.Threading.Tasks.Task.FromResult(0);
    public TEntity Add<TEntity>(TEntity entity) where TEntity : class => entity;
    public TEntity Update<TEntity>(TEntity entity) where TEntity : class => entity;
    public TEntity Remove<TEntity>(TEntity entity) where TEntity : class => entity;
}

public class DbSet<TEntity> : IQueryable<TEntity> where TEntity : class
{
    public TEntity? Find(params object[] keys) => null;
    public System.Threading.Tasks.ValueTask<TEntity?> FindAsync(params object[] keys) => default;
    public TEntity Add(TEntity entity) => entity;
    public System.Threading.Tasks.ValueTask AddAsync(TEntity entity) => default;
    public void AddRange(params TEntity[] entities) { }
    public TEntity Update(TEntity entity) => entity;
    public TEntity Remove(TEntity entity) => entity;
    Type IQueryable.ElementType => typeof(TEntity);
    Expression IQueryable.Expression => Expression.Constant(this);
    IQueryProvider IQueryable.Provider => throw new NotSupportedException();
    IEnumerator<TEntity> IEnumerable<TEntity>.GetEnumerator() => throw new NotSupportedException();
    IEnumerator IEnumerable.GetEnumerator() => throw new NotSupportedException();
}

public class ModelBuilder { }

public class SetPropertyCalls<TEntity>
{
    public SetPropertyCalls<TEntity> SetProperty<TProperty>(Func<TEntity, TProperty> property, TProperty value) => this;
}

public static class EntityFrameworkQueryableExtensions
{
    public static System.Threading.Tasks.Task<List<T>> ToListAsync<T>(this IQueryable<T> source) => System.Threading.Tasks.Task.FromResult(source.ToList());
    public static System.Threading.Tasks.Task<T?> FirstOrDefaultAsync<T>(this IQueryable<T> source, Expression<Func<T, bool>> predicate) => System.Threading.Tasks.Task.FromResult(source.FirstOrDefault(predicate));
    public static System.Threading.Tasks.Task<bool> AnyAsync<T>(this IQueryable<T> source, Expression<Func<T, bool>> predicate) => System.Threading.Tasks.Task.FromResult(source.Any(predicate));
    public static System.Threading.Tasks.Task<decimal> SumAsync<T>(this IQueryable<T> source, Expression<Func<T, decimal>> selector) => System.Threading.Tasks.Task.FromResult(source.Sum(selector));
    public static IQueryable<T> AsNoTracking<T>(this IQueryable<T> source) where T : class => source;
    public static System.Threading.Tasks.Task<int> ExecuteUpdateAsync<T>(this IQueryable<T> source, Func<SetPropertyCalls<T>, SetPropertyCalls<T>> set) => System.Threading.Tasks.Task.FromResult(0);
    public static System.Threading.Tasks.Task<int> ExecuteDeleteAsync<T>(this IQueryable<T> source) => System.Threading.Tasks.Task.FromResult(0);
}
