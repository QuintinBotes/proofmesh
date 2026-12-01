using System;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using Polly;

namespace Bench
{
    public class Library
    {
        private readonly HttpClient _http;

        public Library(HttpClient http) { _http = http; }

        public async Task<string> Breaker(string url)
        {
            var breaker = Policy.Handle<Exception>().CircuitBreakerAsync(2, TimeSpan.FromSeconds(1));
            return await breaker.ExecuteAsync(() => _http.GetStringAsync(url));
        }

        public async Task<string> Retry(string url)
        {
            var retry = Policy.Handle<HttpRequestException>().WaitAndRetryAsync(3, n => TimeSpan.FromSeconds(n));
            return await retry.ExecuteAsync(() => _http.GetStringAsync(url));
        }

        public async Task<string> Timeout(string url)
        {
            var timeout = Policy.TimeoutAsync(5);
            return await timeout.ExecuteAsync(() => _http.GetStringAsync(url));
        }

        public async Task<string> CancelAfter(string url)
        {
            var cts = new CancellationTokenSource();
            cts.CancelAfter(TimeSpan.FromSeconds(5));
            return await _http.GetStringAsync(url, cts.Token);
        }

        public async Task<string> Bulkhead(string url)
        {
            var bulkhead = Policy.BulkheadAsync(10);
            return await bulkhead.ExecuteAsync(() => _http.GetStringAsync(url));
        }

        public async Task<string> Bare(string url)
        {
            return await _http.GetStringAsync(url);
        }

        public async Task<string> ClientTimeout(string url)
        {
            var http = new HttpClient { Timeout = TimeSpan.FromSeconds(5) };
            return await http.GetStringAsync(url);
        }

        public async Task<string> InfiniteTimeout(string url)
        {
            var http = new HttpClient { Timeout = Timeout.InfiniteTimeSpan };
            return await http.GetStringAsync(url);
        }
    }
}
