using Microsoft.AspNetCore.Mvc;

namespace Shop.Web.Controllers;

public abstract class AcmeBaseController : Controller
{
    protected ActionResult View<T>(T model, string name, string layout) { Pending = new ViewRequest(name, layout, model!); return Render(); }
    protected ViewRequest Pending = null!;
    private ActionResult Render() => this.RenderWith(Pending.Name, Pending.Model);
}

public static class AcmeRenderExtensions
{
    public static ActionResult RenderWith(this Controller c, string name, object model) => c.View(name, model);
}

public sealed class InvoicesController : AcmeBaseController
{
    private ActionResult View(object vm, string name, bool headers) => View(vm, name, headers ? "_Print" : "_Layout");
    public ActionResult Print() => View(new object(), "Print", true);
}

public sealed record ViewRequest(string Name, string Layout, object Model);

public sealed class InvoiceLabeler { }

public sealed class Components
{
    public T Get<T>() where T : new() => new T();
}

public sealed class Footer(Components components)
{
    public InvoiceLabeler Labeler() => components.Get<InvoiceLabeler>();
}
