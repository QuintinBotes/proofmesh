using Microsoft.AspNetCore.Mvc;

namespace Shop;

[ApiController]
[Route("api/orders")]
public class OrdersController(Queries queries) : ControllerBase
{
    [HttpGet("all")]
    public List<Order> All() => queries.Everything();

    [HttpGet("totals")]
    public Task<decimal> Totals() => queries.TotalsByCustomer(new[] { 1, 2 });

    [HttpGet("page")]
    public Task<List<Order>> Page() => queries.Page(20);
}
