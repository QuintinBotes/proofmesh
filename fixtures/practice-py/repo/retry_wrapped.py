import requests
from tenacity import Retrying, stop_after_attempt


def pull(url):
    for attempt in Retrying(stop=stop_after_attempt(3)):
        with attempt:
            return requests.get(url)
