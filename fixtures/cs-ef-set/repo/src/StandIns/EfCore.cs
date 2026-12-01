// Minimal stand-ins for the EF Core types the rules match, so the fixture needs no package.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using System.Linq.Expressions;

namespace Microsoft.EntityFrameworkCore;

public class DbContext
{
    public DbSet<TEntity> Set<TEntity>() where TEntity : class => new();
}

public class DbSet<TEntity> : IQueryable<TEntity> where TEntity : class
{
    public TEntity Add(TEntity entity) => entity;
    Type IQueryable.ElementType => typeof(TEntity);
    Expression IQueryable.Expression => Expression.Constant(this);
    IQueryProvider IQueryable.Provider => throw new NotSupportedException();
    IEnumerator<TEntity> IEnumerable<TEntity>.GetEnumerator() => throw new NotSupportedException();
    IEnumerator IEnumerable.GetEnumerator() => throw new NotSupportedException();
}
