using Microsoft.AspNetCore.Mvc;

namespace Shop.Web.Controllers;

public abstract class AcmeWebController : Controller
{
    protected ActionResult View(object model, string viewName) => base.View(viewName, model);

    protected IActionResult Receipt() => View("Receipt");

    protected IActionResult Part(string name) => PartialView(name);

    protected IActionResult Wrap(string name) => Part(name);

    protected IActionResult Sneaky(string name) => Content(name);
}
