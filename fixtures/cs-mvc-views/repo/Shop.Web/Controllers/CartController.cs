using Microsoft.AspNetCore.Mvc;

namespace Shop.Web.Controllers;

public class CartController : Controller
{
    public IActionResult Detail() => View("Detail");

    public IActionResult Summary() => View();

    public async Task<IActionResult> ListAsync()
    {
        await Task.Yield();
        return View(new object());
    }

    public IActionResult Line() => PartialView("_Line");

    public IActionResult Legacy() => View("~/Views/Legacy/Old.cshtml");

    public IActionResult Gone() => View("Missing");

    public IActionResult Dynamic(string name) => View(name);
}
