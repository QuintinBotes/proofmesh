import requests
from requests.adapters import HTTPAdapter
from urllib3.util import Retry

RETRY = Retry(total=3)
PREFIX = "https://"
SCHEMES = (PREFIX,)


def pull(url):
    session = requests.Session()
    session.mount(PREFIX, HTTPAdapter(max_retries=RETRY))
    return session.get(url)
