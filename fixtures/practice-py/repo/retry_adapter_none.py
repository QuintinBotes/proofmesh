import requests
from requests.adapters import HTTPAdapter


def pull(url):
    session = requests.Session()
    session.mount("https://", HTTPAdapter(max_retries=0))
    return session.get(url)
