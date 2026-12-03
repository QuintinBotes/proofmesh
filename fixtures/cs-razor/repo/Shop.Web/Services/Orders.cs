namespace Shop.Web.Services;

public class Order
{
    public int Id { get; set; }
    public string Name { get; set; } = "";
    public decimal Total { get; set; }
}

public interface IOrderService
{
    Task<List<Order>> GetAsync();
    Task SaveAsync(Order order);
    Task<int> CountAsync();
}

public class OrderService : IOrderService
{
    public Task<List<Order>> GetAsync() => Task.FromResult(new List<Order>());
    public Task SaveAsync(Order order) => Task.CompletedTask;
    public Task<int> CountAsync() => Task.FromResult(0);

    // Nothing calls this: a method only a component uses must not be listed beside it.
    public void Purge() { }
}
