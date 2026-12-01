// An invented in-house library: an HTTP wrapper and an eventing wrapper, with stand-ins for Refit and the configuration reader.
using System;
using System.Threading.Tasks;

namespace Acme.Http
{
    public static class AcmeHttp
    {
        public static Task<string> Send(string service, string path) => Task.FromResult("");
        public static Task<string> Call(string service, string verb, string path) => Task.FromResult("");
        public static Task<string> Get(string baseUrl, string path) => Task.FromResult("");
    }
}

namespace Acme.Eventing
{
    [AttributeUsage(AttributeTargets.Class)]
    public sealed class TopicAttribute(string name) : Attribute
    {
        public string Name { get; } = name;
    }

    public sealed record TopicMetadata(string Area, string Name);

    public interface IEventBus
    {
        Task PublishAsync<TEvent>(TEvent message, string? customName = null);
        Task PublishWithMetadataAsync<TEvent>(TEvent message);
        Task PublishRawAsync(string topic, string payload);
        Task ConsumeAsync<TEvent>(Func<TEvent, Task> handler);
    }

    public class EventBus : IEventBus
    {
        public Task PublishAsync<TEvent>(TEvent message, string? customName = null) => Task.CompletedTask;
        public Task PublishWithMetadataAsync<TEvent>(TEvent message) => Task.CompletedTask;
        public Task PublishRawAsync(string topic, string payload) => Task.CompletedTask;
        public Task ConsumeAsync<TEvent>(Func<TEvent, Task> handler) => Task.CompletedTask;
    }

    public static class Helpers
    {
        public static string GetTopicName(string env, string area, string? customName) => $"{env}.{area}.{customName}";
    }
}

namespace Microsoft.Extensions.Configuration
{
    public interface IConfiguration
    {
        string? this[string key] { get; set; }
    }
}

namespace Refit
{
    public abstract class HttpMethodAttribute : Attribute
    {
        protected HttpMethodAttribute(string path) { }
    }

    [AttributeUsage(AttributeTargets.Method)]
    public class GetAttribute : HttpMethodAttribute
    {
        public GetAttribute(string path) : base(path) { }
    }

    [AttributeUsage(AttributeTargets.Method)]
    public class PostAttribute : HttpMethodAttribute
    {
        public PostAttribute(string path) : base(path) { }
    }

    public class ServiceCollection { }

    public static class HttpClientFactoryExtensions
    {
        public static ServiceCollection AddRefitClient<T>(this ServiceCollection services, object? settings = null, string? httpClientName = null) => services;
    }
}
