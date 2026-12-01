using System.Net.Http;
using Polly;

namespace Ledger
{
    public class Rates
    {
        private readonly HttpClient _http;

        public Rates(HttpClient http) { _http = http; }

        public async Task<string> Safe(string url)
        {
            var breaker = Policy.Handle<System.Exception>().CircuitBreakerAsync(2, System.TimeSpan.FromSeconds(1));
            return await _http.GetStringAsync(url);
        }

        public async Task<string> Bare(string url)
        {
            return await _http.GetStringAsync(url);
        }
    }
}
