"""ユニットテスト（クラウド不要）。"""

import re

from fastapi.testclient import TestClient

from app.main import app

client = TestClient(app)


def test_health():
    res = client.get("/health")
    assert res.status_code == 200 and res.json()["status"] == "ok"


def test_index_and_all_referenced_files():
    res = client.get("/")
    assert res.status_code == 200 and "ドット崩し" in res.text
    files = re.findall(r'(?:src|href)="([\w.-]+\.(?:js|css))"', res.text)
    assert {"art.js", "core.js", "render.js", "main.js", "style.css"} == set(files)
    for name in files:
        assert client.get(f"/{name}").status_code == 200, name


def test_unknown_path_is_404():
    assert client.get("/no-such-file.js").status_code == 404
