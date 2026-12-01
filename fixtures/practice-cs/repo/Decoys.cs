using System;
using System.Net.Http;
using System.Threading.Tasks;

namespace Bench
{
    // Named like the practices, and none of them: no library is behind these names.
    public class Decoys
    {
        private readonly HttpClient _http;

        public Decoys(HttpClient http) { _http = http; }

        private static T CircuitBreaker<T>(Func<T> call) { return call(); }

        private static T Retry<T>(Func<T> call) { return call(); }

        public Task<string> NamedLikeABreaker(string url)
        {
            return CircuitBreaker(() => _http.GetStringAsync(url));
        }

        public Task<string> NamedLikeARetry(string url)
        {
            return Retry(() => _http.GetStringAsync(url));
        }

        public async Task<string> RetryLoopWithNoLibrary(string url)
        {
            for (var attempt = 0; attempt < 3; attempt++)
            {
                try { return await _http.GetStringAsync(url); }
                catch (HttpRequestException) { }
            }
            throw new InvalidOperationException("gave up");
        }
    }
}
