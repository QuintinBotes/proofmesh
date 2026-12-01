using System.Net.Http;
using System.Threading.Tasks;

namespace Bench
{
    public class Rates
    {
        private readonly HttpClient _http;

        public Rates(HttpClient http) { _http = http; }

        public async Task<string> Get(string url)
        {
            return await _http.GetStringAsync(url);
        }
    }
}
