import httpx


def pull(url):
    client = httpx.Client(transport=httpx.HTTPTransport(retries=0))
    return client.get(url)
