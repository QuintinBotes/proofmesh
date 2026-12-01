using Acme.Commands;
using Acme.Core;
using Microsoft.AspNetCore.Mvc;

namespace Acme.Api;

[ApiController]
[Route("api/[controller]")]
public class InvoicesController : ControllerBase
{
    // The delegate comes from a package that is not loaded, so `context` has no type.
    [HttpPost("create")]
    public void Create() => Commands.Execute(context => context.Invoices.Add("Contoso", 1));

    // The delegate is declared in the repository, so `context` is typed by it.
    [HttpPost("run")]
    public void Run() => Runner.Run(context => context.Invoices.Add("Contoso", 3));

    // A local of a type the repository declares.
    [HttpPost("typed")]
    public void Typed() { var context = new TransactionContext(); context.Invoices.Add("Contoso", 2); }

    // A parameter of a type the repository declares.
    [HttpPost("remove")]
    public void Remove() => RemoveFrom(new TransactionContext());

    private static void RemoveFrom(TransactionContext context) => context.Invoices.Delete(7);
}
