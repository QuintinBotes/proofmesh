namespace App;

// A stand-in for a test framework's attribute, so the fixture needs no test package.
public class FactAttribute : System.Attribute
{
}

public class TripTests
{
    [Fact]
    public void TotalOfShortTripIsPositive()
    {
        if (new Trip().Total() < 0) throw new System.Exception("negative");
    }
}
