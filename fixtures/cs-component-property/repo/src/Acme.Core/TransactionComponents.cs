namespace Acme.Core;

public partial class TransactionContext
{
    public InvoiceComponent Invoices => Get<InvoiceComponent>();
    public ArchiveComponent Archive { get; } = new();
}
