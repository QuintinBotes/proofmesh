import asyncio
import httpx


async def pull(url):
    async with asyncio.timeout(5):
        return httpx.get(url)
