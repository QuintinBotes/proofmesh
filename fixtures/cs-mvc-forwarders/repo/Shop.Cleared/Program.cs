var builder = WebApplication.CreateBuilder(args);
builder.Services.AddMvc().AddRazorOptions(o =>
{
    o.ViewLocationFormats.Clear();
    o.ViewLocationFormats.Add("/Pages/{1}/{0}.cshtml");
    o.AreaViewLocationFormats.Add("/Zones/{2}/{1}/{0}.cshtml");
});
var app = builder.Build();
app.MapControllerRoute("areas", "{area}/{controller}/{action}");
app.MapControllerRoute("default", "{controller=Orders}/{action=List}");
app.Run();
