import requests
from circuitbreaker import circuit


@circuit(failure_threshold=5)
def pull(url):
    return requests.get(url)
