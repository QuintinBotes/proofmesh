namespace Acme.Shared;

public interface IMeasured
{
    double Length();
}

public class Shape
{
    public virtual string Name => "shape";
}

public static class Geo
{
    public static double Distance(double a, double b) => a - b;
}
