using Microsoft.AspNetCore.Mvc;

namespace Shop;

[ApiController]
[Route("api/orders")]
public class OrdersController(Repo repo) : ControllerBase
{
    [HttpGet("all")]
    public List<Order> All() => repo.All();

    [HttpPost("place")]
    public void Place() => repo.Place(1, 2m);

    [HttpPost("purge")]
    public int Purge() => repo.Purge();
}

[ApiController]
[Route("api/customers")]
public class CustomersController(Repo repo) : ControllerBase
{
    [HttpGet("named")]
    public Customer? Named() => repo.Named("a");
}

[ApiController]
[Route("api/audit")]
public class AuditController(Repo repo) : ControllerBase
{
    [HttpPost("log")]
    public void Log() => repo.Log("seen");
}
