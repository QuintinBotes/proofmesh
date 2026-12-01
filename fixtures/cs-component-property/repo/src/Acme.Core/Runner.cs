using System;

namespace Acme.Core;

// A command runner the repository declares: the lambda's parameter is typed by its delegate.
public static class Runner
{
    public static void Run(Action<TransactionContext> command) => command(new TransactionContext());
}
