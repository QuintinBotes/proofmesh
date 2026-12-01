import pybreaker
import requests


@pybreaker.CircuitBreaker(fail_max=5, reset_timeout=30)
def pull(url):
    return requests.get(url)
