import requests


def pull(url):
    return requests.get(
        url,
        timeout=5,
    )
