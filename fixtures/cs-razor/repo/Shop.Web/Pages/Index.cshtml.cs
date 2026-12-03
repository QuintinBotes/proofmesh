using Microsoft.AspNetCore.Mvc.RazorPages;
using Shop.Web.Services;

namespace Shop.Web.Pages;

public class IndexModel(IOrderService orders) : PageModel
{
    public decimal Total { get; private set; }

    public async Task OnGetAsync() => Total = (await orders.GetAsync()).Sum(o => o.Total);

    public string Greeting() => "Welcome";
}
