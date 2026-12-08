using Microsoft.AspNetCore.Mvc.Razor;

var builder = WebApplication.CreateBuilder(args);
builder.Services.AddControllersWithViews();
builder.Services.Configure<RazorViewEngineOptions>(o => o.ViewLocationFormats.Add("/Views/Admin/Pages/{1}/{0}.cshtml"));
var app = builder.Build();
app.MapControllerRoute("default", "{controller=Invoices}/{action=Print}");
app.Run();
