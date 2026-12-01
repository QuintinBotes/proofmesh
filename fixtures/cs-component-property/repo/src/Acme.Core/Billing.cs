namespace Acme.Core.Billing
{
    // Nested namespaces and a nested type, for names written as Type.Member.
    public class Ledger
    {
        public void Post(int amount) { }
        public void Post(string note) { }
    }

    public class Statement
    {
        public class Line
        {
            public void Render() { }
        }
    }
}
