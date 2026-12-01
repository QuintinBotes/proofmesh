# Named like the practices, and none of them: no library is behind these names.
import requests
from helpers import circuit, retry


@circuit
def named_like_a_breaker(url):
    return requests.get(url)


@retry
def named_like_a_retry(url):
    return requests.get(url)


def retry_loop_with_no_library(url):
    for attempt in range(3):
        try:
            return requests.get(url)
        except requests.RequestException:
            pass
    raise RuntimeError("gave up")
