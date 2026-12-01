import asyncio
import httpx


async def pull(url):
    async with asyncio.BoundedSemaphore(5):
        return httpx.get(url)
