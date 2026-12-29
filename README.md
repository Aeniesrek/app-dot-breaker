# app-dot-breaker（ドット崩し・試作）

約1000万ピクセルの円形の世界を、小さなボールで削っていくブラウザゲーム。すべて消すと名画の線画が残り、濃淡が浮かび上がる。
共通基盤 [app-hosting-kit](https://github.com/Aeniesrek/app-hosting-kit) を使って AWS（ECS Fargate）で公開する。

- ゲームの処理とセーブはブラウザ側で行い、サーバーは静的ファイルを返すだけ（データストアは使わない）
- WebGL2 が必要
- セーブデータはブラウザの localStorage に保存する（URL が変わると引き継がれない）

## 構成
| パス | 内容 |
|---|---|
| `app/static/core.js` | ゲームロジック（DOM 非依存） |
| `app/static/render.js` | 地形と演出の描画（WebGL2） |
| `app/static/main.js` | カメラ・演出・効果音・UI・保存 |
| `app/static/art.js` | 絵のデータ（自動生成） |
| `app/main.py` | 静的ファイルの配信と `/health` |
| `app.yaml` | デプロイ設定 |

## ローカル実行
`app/static/index.html` をブラウザで開く。サーバーを含めて確認する場合：

```bash
pip install -r requirements-dev.txt
pytest && ruff check .
uvicorn app.main:app --reload
```

## デプロイ
`main` への push で本番デプロイ（課金が発生する）。実行環境は夜間に自動で destroy される。手動の destroy は Actions → Destroy (prod)。

## 絵の題材
すべてパブリックドメインの美術作品。画像はメトロポリタン美術館が CC0 で公開しているものを変換して使用。

- 葛飾北斎『冨嶽三十六景 神奈川沖浪裏』 https://www.metmuseum.org/art/collection/search/45434
- 東洲斎写楽『三代目大谷鬼次の江戸兵衛』 https://www.metmuseum.org/art/collection/search/37358
- フィンセント・ファン・ゴッホ『糸杉のある麦畑』 https://www.metmuseum.org/art/collection/search/436535
