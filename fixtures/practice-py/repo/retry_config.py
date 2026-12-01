import httpx


def pull(url):
    client = httpx.Client(transport=httpx.HTTPTransport(retries=3))
    return client.get(url)
