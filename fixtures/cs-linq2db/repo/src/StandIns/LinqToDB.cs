// Minimal stand-ins for the linq2db types the rules match, so the fixture needs no package.
using System.Collections;
using System.Linq.Expressions;

namespace LinqToDB
{
    public interface IDataContext { }

    public class DataConnection : IDataContext
    {
        public ITable<T> GetTable<T>() where T : class => throw new NotSupportedException();
    }

    public interface ITable<T> : IQueryable<T> where T : notnull { }
    public interface IUpdatable<T> { }
    public interface IValueInsertable<T> { }

    public static class DataExtensions
    {
        public static int Insert<T>(this IDataContext db, T obj) where T : notnull => 0;
        public static int InsertOrReplace<T>(this IDataContext db, T obj) where T : notnull => 0;
        public static int Update<T>(this IDataContext db, T obj) where T : notnull => 0;
        public static int Delete<T>(this IDataContext db, T obj) where T : notnull => 0;
    }

    public static class LinqExtensions
    {
        public static int Delete<T>(this IQueryable<T> source) => 0;
        public static int Update<T>(this IQueryable<T> source, Expression<Func<T, T>> set) => 0;
        public static IUpdatable<T> Set<T, TV>(this IQueryable<T> source, Expression<Func<T, TV>> column, TV value) => throw new NotSupportedException();
        public static IUpdatable<T> Set<T, TV>(this IUpdatable<T> source, Expression<Func<T, TV>> column, TV value) => source;
        public static int Update<T>(this IUpdatable<T> source) => 0;
        public static IValueInsertable<T> Value<T, TV>(this ITable<T> source, Expression<Func<T, TV>> column, TV value) where T : notnull => throw new NotSupportedException();
        public static int Insert<T>(this IValueInsertable<T> source) => 0;
    }

    public static class AsyncExtensions
    {
        public static System.Threading.Tasks.Task<List<T>> ToListAsync<T>(this IQueryable<T> source) => System.Threading.Tasks.Task.FromResult(source.ToList());
    }
}

namespace LinqToDB.Mapping
{
    [AttributeUsage(AttributeTargets.Class)]
    public class TableAttribute : Attribute
    {
        public TableAttribute() { }
        public TableAttribute(string name) { Name = name; }
        public string? Name { get; set; }
        public string? Schema { get; set; }
        public bool IsColumnAttributeRequired { get; set; } = true;
    }

    [AttributeUsage(AttributeTargets.Property)]
    public class ColumnAttribute : Attribute
    {
        public ColumnAttribute() { }
        public ColumnAttribute(string name) { Name = name; }
        public string? Name { get; set; }
        public bool IsColumn { get; set; } = true;
    }

    [AttributeUsage(AttributeTargets.Property)]
    public class NotColumnAttribute : Attribute { }

    [AttributeUsage(AttributeTargets.Property)]
    public class PrimaryKeyAttribute : Attribute { }
}
