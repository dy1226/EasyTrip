<div align="center">

🇨🇳 [中文](README.md) | 🇺🇸 [English](README_en.md) | 🇯🇵 **日本語**

# EasyTrip - AI 旅行エージェント

**pi agent SDK を基盤にした、Amap（高徳地図）ネイティブな旅行プランナー**
</div>

> [!IMPORTANT]
> ローカルですぐ試せます。フル機能には Amap と LLM のキーが必要です（`.env.example` 参照）。

## 概要

都市・日数・好みを入力すると、計画エージェントが観光地・天気・ホテルを並行して収集し、日別のタイムライン形式の旅程にまとめます。

v4 からバックエンドは **TypeScript + pi agent SDK** に書き直されました（従来は Python/FastAPI）。

- **Amap のみ**：Google Maps アダプタと二重エンジンのフォールバックを削除。
- **小紅書（Xiaohongshu）の収集は一時停止**：観光地は Amap POI 検索から取得し、ブラウザ検索用のポートだけ残しています。
- **ナレッジグラフを削除**：`graph_data` を生成せず、ECharts のグラフ表示も削除しました。

## ハイライト

- **ネイティブなツール呼び出し**：`submit_trip_plan` は JSON Schema で制約され、不正な引数はモデルに返して再試行させます。
- **並列サブエージェント**：`attraction_agent` / `weather_agent` / `hotel_agent` を一度に呼び出し、pi が並列実行します。
- **再開可能なセッション**：pi の `SessionManager` が `data/sessions/*.jsonl` に保存します。
- **イベントソーシングなタスク管理**：状態遷移を `data/tasks/{taskId}.events.jsonl` に追記し、WebSocket は「スナップショット先行 + 差分」で配信します。
- **ポート & アダプタ**：ドメイン層は pi・Amap・Fastify に依存しません。
- **Amap のレート制限とサーキットブレーカー**。
- **好みの記憶**：SQLite に保存し、重みの減衰・マージ・TOP-K 想起を行います。
- **フロントエンドの再設計**：紙地図風のデザイン、複数都市エディタ、リアルタイム活動フィード、タイムライン旅程、チャットドック、記憶センター。

## クイックスタート

必要環境：Node.js **22.19+**。任意：Amap MCP 用の `uvx`（無い場合は REST にフォールバック）。

```bash
cp .env.example .env   # Amap と LLM のキーを設定

cd server && npm install && npm run dev
cd frontend && npm install && npm run dev
```

Docker: `docker-compose up -d --build`

## テスト

```bash
cd server && npm test
cd frontend && npm test
```

## ライセンス

GPL-2.0（[LICENSE](LICENSE) 参照）。
