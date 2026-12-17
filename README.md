![](https://img.shields.io/badge/license-GPL--2.0-orange) ![](https://img.shields.io/badge/version-v4.0.0-green) ![](https://img.shields.io/badge/Docker-Build-blue?logo=docker) ![](https://img.shields.io/badge/node-22+-green.svg) ![](https://img.shields.io/badge/typescript-5.x-blue.svg) ![](https://img.shields.io/badge/pi-agent-SDK-purple.svg) ![](https://img.shields.io/badge/vue-3.x-brightgreen.svg) [![CI](https://github.com/dy1226/EasyTrip/actions/workflows/ci.yml/badge.svg)](https://github.com/dy1226/EasyTrip/actions/workflows/ci.yml)
[🇨🇳 中文](README.md) | [🇺🇸 English](README_en.md) | [🇯🇵 日本語](README_ja.md)

# EasyTrip - AI 旅行智能体

[Agent 断点恢复](server/eval/checkpoint.md) · [上下文工程与实验](server/eval/context-engineering.md) · [自适应路由实测](server/eval/route-live-results.md) · [Agent 架构与复盘](server/eval/phase4-interview.md) · [三组对照评测](server/eval/phase4-results.md) · [离线演示（保存后打开）](server/eval/phase4-demo.html) · [评测复现](server/eval/README.md)

**以 pi agent SDK 为底座的高德原生旅行规划平台**

> \[!IMPORTANT\]  
> 本地部署可直接体验；完整体验需要配置高德 Key 与大模型 Key（见 `.env.example`）。

## 项目简介

**EasyTrip** 是一个 AI 文旅智能体：输入城市、天数与偏好，由规划 agent 并行搜集景点、天气与酒店资料，再逐日排成可执行的时间轴行程。

v4 起后端从 Python/FastAPI 重写为 **TypeScript + pi agent SDK**，并做了三处收缩与强化：

*   **只用高德**：移除 Google Maps 适配器与双引擎回退，地图、POI、天气、地理编码统一走高德（MCP + REST）。
*   **暂不爬取小红书**：景点来源改为高德 POI 搜索，`ContentSearchProvider` 端口预留了浏览器搜索的接入位。
*   **去掉知识图谱**：不再生成 `graph_data`，前端也不再渲染 ECharts 关系图。

## 核心亮点

*   **原生工具调用**：`submit_trip_plan` 工具用 JSON Schema 约束输出，参数不合法时由框架把错误回传给模型重试；不再需要正则抠 JSON 与多层 JSON 修复流水线。
*   **Agent 断点恢复**。按城市保存研究结果与累计 Token 用量，服务重启后自动补跑未完成的研究。已落盘的规划结果可直接进入交付流程。[恢复边界与跨进程测试](server/eval/checkpoint.md)
*   **自适应 Agent 路由**。默认单城和两天以内的行程直接规划。多城三天起且每城研究配额至少 3,000 Token 时启用并行研究。活动流显示决策理由，两条路径复用同一套真实性核验和修复逻辑。[回放评测](server/eval/route-results.md)
*   **多 Agent 协作**。Supervisor 按城市调度独立研究会话，每座城市从高德结果中选择候选 ID。规划会话汇总候选并调用天气、酒店等工具。对失败日期支持部分交付和单日重试。[架构、接口与验证记录](server/eval/phase3-results.md)
*   **可续跑的会话**：pi 的 `SessionManager` 把会话写入 `data/sessions/*.jsonl`，任务中断后可以恢复上下文。
*   **任务事件溯源**：任务状态 `queued → running(collecting|planning|validating) → completed|failed|cancelled`，每次转移追加到 `data/tasks/{taskId}.events.jsonl`，快照由事件重放得出；WebSocket 采用"快照先行 + 增量订阅"。
*   **端口与适配器**：`domain` 不依赖 pi / 高德 / Fastify；`application` 只依赖 `ports`；外部能力（LLM、地图、存储）都是可替换、可 mock 的适配器。
*   **高德限速与熔断**：令牌桶限速 + 熔断器（打开/半开/关闭），避免每个景点都等超时。
*   **偏好记忆**：SQLite 存储，权重随时间衰减（`0.97^days`）、同文本合并、TOP-K 召回并注入规划提示词。
*   **重新设计的前端**：纸质地图风格（米白 + 墨蓝 + 朱砂），多城市停留编辑器、实时 Agent 活动流、时间轴行程、悬浮对话坞与偏好记忆中心。

## 系统架构

```mermaid
flowchart LR
  Web["VueFrontend"] -->|"HTTP + WS"| Api["FastifyAPI"]
  Api --> App["ApplicationUseCases"]
  App --> Domain["DomainRules"]
  App --> Ports["Ports"]
  Ports --> Pi["PiAgentAdapter"]
  Ports --> Amap["AmapAdapter"]
  Ports --> Repo["TaskRepository"]
  Ports --> Mem["MemoryStore"]
  Pi -->|"tool calls"| Amap
  Pi -->|"events"| Api
  Repo --> Store[("JSONL + SQLite")]
```

### 目录结构

```r
EasyTrip/
  server/                 # 后端（TypeScript + pi SDK）
    src/
      domain/             # 纯业务规则：日期连续、预算一致、多城分配
      application/        # 用例：PlanTrip、Chat、Memory
      ports/              # MapProvider、AgentRunner、TaskRepository、MemoryStore…
      adapters/
        amap/             # REST、MCP、限速、熔断
        pi/               # agent-runner、模型接入、工具、扩展、提示词
        persistence/      # JSONL 任务仓库、SQLite 记忆与缓存
        web/              # Fastify 路由与 WebSocket Hub
        browser/          # 浏览器搜索占位实现
      contracts/          # zod schema：请求 / 计划 / WS 事件
      config/             # 运行时配置（环境变量 + runtime_settings.json）
    test/                 # unit / contract / golden / e2e
  frontend/               # Vue 3 + Vite 前端
```

## 快速开始

### 1\. 准备环境

*   Node.js **22.19+**（pi SDK 1.x 要求）
*   可选：`uv`/`uvx`（高德 MCP 通过 `uvx amap-mcp-server` 拉起，缺失时自动降级到 REST）

### 2\. 配置

```bash
cp .env.example .env
# 编辑 .env：填入 VITE_AMAP_WEB_KEY、VITE_AMAP_WEB_JS_KEY、LLM_API_KEY / LLM_BASE_URL / LLM_MODEL_ID
```

### 3\. 本地开发

```bash
# 后端（默认 7860）
cd server && npm install && npm run dev

# 前端（默认 5173，已代理 /api 到 7860）
cd frontend && npm install && npm run dev
```

### 4\. Docker

```bash
docker-compose up -d --build
# 打开 http://localhost:7860
```

## API 一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/trip/plan` | 提交规划任务，立即返回 `task_id` |
| WS | `/api/trip/ws/:taskId` | 快照先行 + 增量事件 |
| GET | `/api/trip/status/:taskId` | 任务快照（轮询/重连） |
| POST | `/api/trip/cancel/:taskId` | 取消执行中的任务 |
| GET | `/api/trip/history` | 历史计划列表 |
| GET | `/api/trip/history/:planId` | 历史计划详情 |
| POST | `/api/chat` | 围绕当前行程问答 |
| GET/PUT | `/api/settings` | 运行时配置（密钥掩码） |
| GET/DELETE | `/api/memory` | 偏好记忆列表 / 清空 |
| DELETE | `/api/memory/:memoryId` | 删除单条记忆 |

## 测试

```bash
cd server && npm test        # domain / 契约 / golden / 假 LLM E2E
cd frontend && npm test      # 组件测试
cd frontend && npm run test:e2e   # Playwright 端到端流程（首次需 npx playwright install chromium）
```

端到端测试用 `e2e/fixtures.ts` 把后端 HTTP 与 WebSocket 全部 mock 掉，不需要高德或大模型 Key；本机已装 Chrome 时可用 `npm run test:e2e -- --project=chrome` 跳过浏览器下载。

### 评测（eval）

在 Node.js 22.19+ 环境下，从仓库根目录执行以下命令。

```bash
cd server
npm run eval -- --fixture   # 固定合成轨迹，无需外部服务
npm run eval:check          # 对照已审核的 eval/baseline.json
```

CI 回放 11 条合成轨迹，覆盖一次通过、错误后重提、持续失败和无提交。预期失败的用例用于验证错误能否被识别。合成结果只用于回归检查。查看 [评测说明](server/eval/README.md) 了解指标、真实模型录制和回放。

[历史真实模型报告](server/eval/report.md) 在旧校验规则下最终通过 8/8，未记录首次尝试，无法推算首次通过率。

## 配置项

见 `.env.example`。关键项：

*   `VITE_AMAP_WEB_KEY`：后端高德 Web 服务 Key（POI、天气、地理编码）
*   `VITE_AMAP_WEB_JS_KEY` / `VITE_AMAP_SECURITY_JS_CODE`：前端地图渲染
*   `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL_ID`：任意 OpenAI 兼容接口
*   `PLANNER_MODEL_ID` / `COLLECTOR_MODEL_ID`：可选，按角色分模型
*   `AMAP_QPS`：高德请求速率上限（默认 3）
*   `ENABLE_USER_MEMORY`：是否启用偏好记忆
*   `TRIP_CONTEXT_MODE` 默认使用 `focused`。按需读取目标日，压缩重复候选及局部修复输入。可用 `full` 恢复完整输入，`compact` 用于实验。
*   `TRIP_AGENT_MODE` 默认为 `auto`。设为 `single` 或 `multi` 可强制指定固定模式。旧开关 `TRIP_SINGLE_AGENT=1` 优先。更改后需重启后端。
*   `TASK_TOKEN_BUDGET`：单任务 token 预算

## 许可证

GPL-2.0，见 [LICENSE](LICENSE)。