using Microsoft.AspNetCore.Mvc;

namespace Shop.Cleared.Controllers;

public sealed class OrdersController : Controller
{
    public IActionResult List() => View("List");

    public IActionResult Old() => View("Old");
}

[Area("Back")]
public sealed class StockController : Controller
{
    public IActionResult Index() => View();
}
