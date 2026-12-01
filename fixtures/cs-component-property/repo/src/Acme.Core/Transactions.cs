namespace Acme.Core;

public abstract class ContextBase
{
    protected T Get<T>() where T : new() => new T();
}

// One class in several files, as a large context is.
public partial class TransactionContext : ContextBase
{
}
