using System;
using System.Linq;
using Clinic.Data;
using Microsoft.AspNetCore.Mvc;

namespace Clinic.Api;

[ApiController]
[Route("api/groups")]
public class GroupsController : ControllerBase
{
    private readonly ClinicContext ctx = new ClinicContext();

    // Through the component that owns the DbSet.
    [HttpPost("add")]
    public void Add() => ctx.GroupsComponent.Add(Guid.NewGuid());

    [HttpPost("remove")]
    public void Remove() => ctx.GroupsComponent.Delete(Guid.NewGuid());

    // LINQ over the DbSet itself.
    [HttpPost("list")]
    public int List() => ctx.Groups.Count();
}

[ApiController]
[Route("api/payments")]
public class PaymentsController : ControllerBase
{
    private readonly ClinicContext ctx = new ClinicContext();

    // Loads an Owner, whose Groups navigation is the only link to the Group table.
    [HttpPost("get")]
    public Owner Get(Guid id) => ctx.Owners.Find(id)!;

    // Walks the navigation from the loaded Owner without touching the Groups DbSet.
    [HttpPost("count")]
    public int Count(Guid id) => ctx.Owners.Find(id)!.Groups.Count;

    // Builds and inspects an entity in memory; no query.
    [HttpPost("describe")]
    public Guid Describe(Group group) => Group.Create(group.Owner.Id).OwnerId;
}
