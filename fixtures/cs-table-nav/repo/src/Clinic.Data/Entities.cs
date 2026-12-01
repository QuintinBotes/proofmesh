using System;
using System.Collections.Generic;
using Microsoft.EntityFrameworkCore;

namespace Clinic.Data;

public class Owner
{
    public Guid Id { get; set; }
    public ICollection<Group> Groups { get; set; } = new List<Group>();
}

public class Group
{
    public Guid Id { get; set; }
    public Guid OwnerId { get; set; }
    public Owner Owner { get; set; } = null!;
    public static Group Create(Guid ownerId) => new Group { OwnerId = ownerId };
}

public partial class ClinicContext : DbContext
{
    public DbSet<Owner> Owners { get; set; } = null!;
    public DbSet<Group> Groups { get; set; } = null!;
}

// A second part of the context, as a large one has, exposing a component that owns the Groups work.
public partial class ClinicContext
{
    public GroupComponent GroupsComponent => new GroupComponent(this);
}

public class GroupComponent
{
    private readonly ClinicContext context;
    public GroupComponent(ClinicContext context) { this.context = context; }

    public void Add(Guid ownerId) => context.Groups.Add(new Group { OwnerId = ownerId });
    public void Delete(Guid id) => context.Groups.Remove(context.Groups.Find(id)!);
}
