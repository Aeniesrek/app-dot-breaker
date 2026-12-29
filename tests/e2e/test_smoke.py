"""E2E テスト（デプロイワークフローの手順4）。BASE_URL のアプリに実際にリクエストする。

  BASE_URL=http://127.0.0.1:8000 pytest tests/e2e
"""

import os

import httpx
import pytest

BASE_URL = os.getenv("BASE_URL", "").rstrip("/")
pytestmark = pytest.mark.skipif(not BASE_URL, reason="BASE_URL が無いので実物の確認はしない")


def test_health():
    res = httpx.get(f"{BASE_URL}/health", timeout=10)
    assert res.status_code == 200 and res.json()["status"] == "ok"


def test_game_files():
    page = httpx.get(f"{BASE_URL}/", timeout=10)
    assert page.status_code == 200 and "ドット崩し" in page.text
    for name in ("art.js", "core.js", "render.js", "main.js", "style.css"):
        assert httpx.get(f"{BASE_URL}/{name}", timeout=10).status_code == 200, name
