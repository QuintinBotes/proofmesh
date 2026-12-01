import backoff
import httpx


@backoff.on_exception(backoff.expo, httpx.HTTPError, max_tries=3)
def pull(url):
    return httpx.get(url)
