var builder = WebApplication.CreateBuilder(args);
builder.Services.AddControllersWithViews();
var app = builder.Build();
app.MapControllerRoute("areas", "{area}/{controller}/{action}");
app.MapControllerRoute("default", "{controller=Cart}/{action=Detail}");
app.Run();
