using Microsoft.AspNetCore.Mvc;

namespace Shop.Web.Controllers;

public sealed class InvoicesController : AcmeWebController
{
    public ActionResult Print() => View(new object(), "Print");

    public IActionResult Paid() => Receipt();

    public IActionResult Label() => Wrap("_Label");

    public ActionResult Gone() => View(new object(), "Missing");

    public ActionResult Dynamic(string n) => View(new object(), n);

    public IActionResult Other() => Sneaky("x");
}
