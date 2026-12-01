import requests


def pull(url):
    first = requests.get(url, timeout=5)
    second = requests.get(url)
    return first, second
