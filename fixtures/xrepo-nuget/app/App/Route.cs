using Acme.Shared;

namespace App;

public class Pin : Shape
{
}

public class Leg : IMeasured
{
    public double Length() => Geo.Distance(3, 1);
}

public class Trip
{
    private Shape? outline;

    public double Total() => Geo.Distance(5, 2) + new Leg().Length();
}
