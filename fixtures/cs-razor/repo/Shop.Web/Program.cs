using Shop.Web.Services;

var builder = WebApplication.CreateBuilder(args);
builder.Services.AddScoped<IOrderService, OrderService>();
builder.Services.AddRazorPages();
var app = builder.Build();
app.MapRazorPages();
app.Run();
