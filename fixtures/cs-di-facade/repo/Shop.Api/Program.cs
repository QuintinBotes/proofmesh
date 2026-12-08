using Shop.Api;

var builder = WebApplication.CreateBuilder(args);
var services = new AppServices(builder.Services);
services.Register<IPriceClient, PriceClient>();
services.Singleton<Clock>();
services.Pair<ITaxClient, TaxClient>();
builder.Services.AddClient<IStockClient, StockClient>();
builder.Services.AddScoped<Checkout>();
var app = builder.Build();
app.Run();
