namespace Shop.Api;

public sealed class AppServices(IServiceCollection inner)
{
    private readonly IServiceCollection _inner = inner;

    public void Register<TService, TImpl>() where TService : class where TImpl : class, TService => _inner.AddScoped<TService, TImpl>();

    public void Singleton<TImpl>() where TImpl : class => _inner.AddSingleton<TImpl>();

    public void Pair<TService, TImpl>() where TService : class where TImpl : class, TService => Register<TService, TImpl>();
}

public static class ServiceFacade
{
    public static IServiceCollection AddClient<TService, TImpl>(this IServiceCollection services) where TService : class where TImpl : class, TService =>
        services.AddTransient<TService, TImpl>();
}
