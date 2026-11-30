import os


def database_url():
    return os.environ['DATABASE_URL']


def api_key():
    return os.getenv('API_KEY')


def region():
    return os.environ.get("ONLY_IN_PYTHON", "eu")
