using Microsoft.AspNetCore.Mvc;

namespace Shop.Web.Controllers;

public sealed class RefundsController : Controller
{
    public IActionResult List() => View("List");
}
