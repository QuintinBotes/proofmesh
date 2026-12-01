import httpx


def pull(url):
    return httpx.get(url, timeout=10.0)
