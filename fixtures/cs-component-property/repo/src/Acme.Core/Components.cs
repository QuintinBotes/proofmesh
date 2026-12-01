using Acme.Data;

namespace Acme.Core;

public class InvoiceComponent
{
    private readonly AcmeContext context = new AcmeContext();

    public void Add(string customer, int quantity) => context.Invoices.Find(Invoice.Create().Id);
    public void Delete(int id) => context.Invoices.Find(id);
}

// A second component whose Add must not be taken for the invoice one.
public class ArchiveComponent
{
    public void Add(string customer, int quantity) { }
}
