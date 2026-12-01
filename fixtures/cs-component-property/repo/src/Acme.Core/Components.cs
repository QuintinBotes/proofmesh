using Acme.Data;

namespace Acme.Core;

public class InvoiceComponent
{
    public void Add(string customer, int quantity) => Invoice.Create();
    public void Delete(int id) { }
}

// A second component whose Add must not be taken for the invoice one.
public class ArchiveComponent
{
    public void Add(string customer, int quantity) { }
}
