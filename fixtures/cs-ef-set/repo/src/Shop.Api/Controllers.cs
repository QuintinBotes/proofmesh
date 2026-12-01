using System.Collections.Generic;
using Microsoft.AspNetCore.Mvc;
using Shop.Data;

namespace Shop.Api;

[ApiController]
[Route("api/widgets")]
public class WidgetsController : ControllerBase
{
    private readonly WidgetRepo repo = new WidgetRepo(new ShopDb());

    [HttpPost("find")]
    public List<Widget> Find() => repo.Find("w");

    [HttpPost("add")]
    public void Add() => repo.Add(new Widget());
}

[ApiController]
[Route("api/gadgets")]
public class GadgetsController : ControllerBase
{
    private readonly GadgetRepo repo = new GadgetRepo(new ShopDb());

    [HttpPost("all")]
    public int All() => repo.All().Count;
}

[ApiController]
[Route("api/sprockets")]
public class SprocketsController : ControllerBase
{
    private readonly SprocketRepo repo = new SprocketRepo(new ShopDb());
    private readonly Direct direct = new Direct();

    [HttpPost("count")]
    public int Count() => repo.Count();

    [HttpPost("direct")]
    public int Everything() => direct.Everything().Count;
}
