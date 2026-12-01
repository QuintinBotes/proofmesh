using System;
using System.ComponentModel.DataAnnotations;

namespace Shop.Orders;

public enum OrderStatus { Open, Paid, Cancelled }

public static class Limits
{
    public const int MaxItems = 50;
    public const decimal MinTotal = 5m;
}

public class OrderRequest
{
    [Required]
    public string Customer { get; set; } = "";

    [Range(1, 100)]
    public int Quantity { get; set; }

    [StringLength(20)]
    public string? Note { get; set; }

    [JsonIgnore]
    public string Internal { get; set; } = "";
}

public class OrderService
{
    public void Place(Order order, int quantity)
    {
        if (order == null) throw new ArgumentNullException(nameof(order));
        if (quantity <= 0) throw new ArgumentOutOfRangeException(nameof(quantity));
        if (order.Items.Count > Limits.MaxItems) throw new InvalidOperationException("too many items");
        if (order.Status == OrderStatus.Cancelled) throw new InvalidOperationException("cancelled");
        if (string.IsNullOrWhiteSpace(order.Customer)) throw new ArgumentException("customer required");
        if (order.Total < Limits.MinTotal)
        {
            return;
        }
        if (order.Status is OrderStatus.Paid)
        {
            order.IssueReceipt();
        }
        switch (order.Status)
        {
            case OrderStatus.Open:
                break;
            case OrderStatus.Cancelled:
                throw new InvalidOperationException("cancelled");
        }
    }

    public int Factorial(int n)
    {
        if (n <= 1) return 1;
        return n * Factorial(n - 1);
    }

    public void Drain(Queue queue)
    {
        if (queue == null) return;
        for (var i = 0; i < queue.Count; i++)
        {
            if (i >= queue.Limit) return;
            queue.Pop();
        }
    }
}

public class OrderValidator : AbstractValidator<OrderRequest>
{
    public OrderValidator()
    {
        RuleFor(x => x.Customer).NotEmpty().MaximumLength(80);
        RuleFor(x => x.Quantity)
            .InclusiveBetween(1, 100);
        RuleFor(x => x.Note);
    }
}
