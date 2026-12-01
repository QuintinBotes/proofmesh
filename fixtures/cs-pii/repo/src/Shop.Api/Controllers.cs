using Microsoft.AspNetCore.Mvc;
using Shop.Data;

namespace Shop.Api;

[ApiController]
[Route("api/customers")]
public class CustomersController(CustomerRepository customers) : ControllerBase
{
    // Reads Email, which only its name marks as personal.
    [HttpGet("{id}/contact")]
    public string Contact(int id) => customers.Load(id).Email;

    // Reads FullName, which [PersonalData] marks.
    [HttpGet("{id}/name")]
    public string Name(int id) => customers.Load(id).FullName;

    // Reads Notes and Nickname: Notes is not personal, Nickname is marked by the house attribute.
    [HttpGet("{id}/notes")]
    public string Notes(int id)
    {
        var customer = customers.Load(id);
        return customer.Notes + customer.Nickname;
    }

    // Reads Id only.
    [HttpGet("{id}/exists")]
    public int Exists(int id) => customers.Load(id).Id;
}

[ApiController]
[Route("api/products")]
public class ProductsController(ProductRepository products) : ControllerBase
{
    [HttpGet("{id}")]
    public string Get(int id) => products.Load(id).Name;
}

public static class Program
{
    public static void Main() { }
}
