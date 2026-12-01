import asyncio
import httpx

limit = asyncio.Semaphore(5)


async def pull(url):
    async with limit:
        return httpx.get(url)
