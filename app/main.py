"""ドット崩し（試作）を配信する Web サーバー。

ゲームの処理とセーブはすべてブラウザ側（app/static/）で行い、サーバーは静的ファイルを返すだけ。
"""

from __future__ import annotations

import os
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles

APP_NAME = os.getenv("APP_NAME", "local")
APP_VERSION = os.getenv("APP_VERSION", "local")
STATIC = Path(__file__).parent / "static"

app = FastAPI(title=APP_NAME, docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(GZipMiddleware, minimum_size=1024)


@app.middleware("http")
async def revalidate(request: Request, call_next):
    """更新後に古いファイルが混ざらないよう、毎回サーバーに変更の有無を確認させる。"""
    response = await call_next(request)
    response.headers["Cache-Control"] = "no-cache"
    return response


@app.get("/health")
def health() -> dict:
    return {"status": "ok", "app": APP_NAME, "version": APP_VERSION}


app.mount("/", StaticFiles(directory=STATIC, html=True), name="static")
