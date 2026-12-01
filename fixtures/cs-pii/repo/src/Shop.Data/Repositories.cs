namespace Shop.Data;

public class CustomerRepository
{
    public Customer Load(int id) => new Customer();
}

public class ProductRepository
{
    public Product Load(int id) => new Product();
}
