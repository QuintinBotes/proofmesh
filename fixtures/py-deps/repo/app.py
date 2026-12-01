from typing import Annotated

from fastapi import Depends, FastAPI

app = FastAPI()


def common_parameters(q: str = ""):
    return {"q": q}


@app.get("/items/")
async def read_items(commons: Annotated[dict, Depends(common_parameters)]):
    return commons
