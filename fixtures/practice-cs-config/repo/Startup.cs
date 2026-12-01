using Microsoft.Extensions.DependencyInjection;

namespace Bench
{
    public static class Startup
    {
        public static void Register(IServiceCollection services)
        {
            services.AddHttpClient("rates").AddStandardResilienceHandler();
        }
    }
}
