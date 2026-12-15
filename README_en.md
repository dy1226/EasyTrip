<div align="center">

🇨🇳 [中文](README.md) | 🇺🇸 **English** | 🇯🇵 [日本語](README_ja.md)

# EasyTrip - AI Travel Agent

**An Amap-native travel planner built on the pi agent SDK**
</div>

> [!IMPORTANT]
> You can run it locally right away; a full experience needs an Amap key and an LLM key (see `.env.example`).

## What it is

Give EasyTrip cities, days and preferences. A planning agent gathers attractions, weather and hotels in parallel, then lays out a day-by-day itinerary.

Since v4 the backend is **TypeScript + pi agent SDK** instead of Python/FastAPI, with three deliberate changes:

- **Amap only**: the Google Maps adapter and the dual-engine fallback are gone. Maps, POI, weather and geocoding all go through Amap (MCP + REST).
- **No Xiaohongshu scraping (for now)**: attractions come from Amap POI search; a `ContentSearchProvider` port leaves room for browser search later.
- **No knowledge graph**: `graph_data` is no longer produced and the ECharts graph is gone from the UI.

## Highlights

- **Native tool calling**: `submit_trip_plan` is constrained by a JSON Schema; invalid arguments are returned to the model for a retry. No regex JSON extraction or multi-stage JSON repair.
- **Parallel sub-agents**: `attraction_agent` / `weather_agent` / `hotel_agent` are tools the main agent calls in one batch; pi runs them in parallel.
- **Resumable sessions**: pi's `SessionManager` persists each run to `data/sessions/*.jsonl`.
- **Event-sourced tasks**: `queued → running(collecting|planning|validating) → completed|failed|cancelled`, appended to `data/tasks/{taskId}.events.jsonl`; snapshots are replayed from the log and WebSocket clients get "snapshot first, then deltas".
- **Ports & adapters**: the domain layer knows nothing about pi, Amap or Fastify.
- **Rate limiting & circuit breaking** for Amap, plus token-bucket queuing.
- **Preference memory** in SQLite with weight decay, merging and top-K recall.
- **Redesigned frontend**: a paper-map aesthetic with a multi-city editor, a live agent activity feed, a timeline itinerary, a chat dock and a memory center.

## Quick start

Requirements: Node.js **22.19+** (pi SDK 1.x). Optional: `uv`/`uvx` for the Amap MCP server (falls back to REST).

```bash
cp .env.example .env   # fill in Amap + LLM keys

cd server && npm install && npm run dev      # http://localhost:7860
cd frontend && npm install && npm run dev    # http://localhost:5173
```

Docker:

```bash
docker-compose up -d --build
```

## Tests

```bash
cd server && npm test       # domain, contract, golden, fake-LLM E2E
cd frontend && npm test     # component tests
```

## License

GPL-2.0, see [LICENSE](LICENSE).
