import httpx
import requests
from tenacity import retry, stop_after_attempt


@retry(stop=stop_after_attempt(3))
def pull(url):
    return httpx.get(url)


def push(url):
    return requests.get(url)
