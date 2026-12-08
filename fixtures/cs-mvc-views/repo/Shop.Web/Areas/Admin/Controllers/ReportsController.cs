using Microsoft.AspNetCore.Mvc;

namespace Shop.Web.Areas.Admin.Controllers;

[Area("Admin")]
public class ReportsController : Controller
{
    public IActionResult Index() => View();

    public IActionResult Chart() => PartialView("_Chart");
}
