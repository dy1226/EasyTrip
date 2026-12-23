# EasyTrip · AI 旅行规划助手

[![CI](https://github.com/dy1226/EasyTrip/actions/workflows/ci.yml/badge.svg)](https://github.com/dy1226/EasyTrip/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-GPL--2.0-blue)](LICENSE)
[English](README_en.md) · [日本語](README_ja.md) · [离线演示](server/eval/phase4-demo.html) · [评测与复现](server/eval/README.md)

输入城市、停留天数、旅行偏好和可选预算，EasyTrip 会生成逐日行程，在地图上展示景点，并标出尚未核实的地点和路段。规划过程中可以实时查看 Agent 的检索、规划与修复进度。

例如，北京两天、天津两天、秦皇岛一天。如果模型把第 4 天排到了秦皇岛，后端会要求它只重排当天。如果地图暂时查不到两个景点之间的耗时，系统会保留行程并标记这段路待确认。

## 规划流程

```mermaid
flowchart TD
    A["旅行需求"] --> B{"Supervisor 按城市数、天数和 Token 预算路由"}
    B -->|单 Agent| D["Planner 统筹逐日行程"]
    B -->|多 Agent| C["按城市并行检索并筛选高德景点"]
    C -->|汇总候选与研究状态| D
    D <-->|按需查询| E["景点、天气、酒店工具"]
    D -->|提交结构化行程| F["后端核对日期、城市、地点、时间与预算"]
    F -->|通过| G["交付行程并标注待确认项"]
    F -->|可修复| H["反馈错误日期与原因"]
    H -->|局部修复或重新规划| D
    F -->|次数用尽且有合格日期| I["部分交付，支持单日重试"]
    F -->|无可交付日期且次数用尽| J["返回失败原因"]
```

## 技术亮点

| 能力 | 实现方式 |
| --- | --- |
| [自适应多 Agent 协作](server/src/application/supervisor.ts) | 简单任务由 Planner 直接规划。多城长行程在预算充足时最多并行研究 3 座城市。每个研究会话只提交候选 ID，后端从高德查询结果中取回完整地点信息。 |
| [地点与路线核验](server/src/application/verify-plan.ts) | 优先复用已查到的地点，必要时补查高德。明确错城会触发修复，证据不足则标记待确认。按相邻景点查询交通耗时，结合游玩时长检查每日上限。 |
| [局部修复与部分交付](server/eval/phase3-results.md) | 同一天的错误只重写当天，合并后重新验收整份行程。最多提交 3 次，仍有错误时可保留合格日期。单日重试使用版本校验和进程内互斥防止重复提交。 |
| [多级缓存与并发控制](server/eval/map-load.md) | 研究、规划和核验共用高德 REST 查询缓存。进程内合并相同请求，跨实例通过 Redis 租约协调，并按凭证共享滑动窗口限额。 |
| [上下文工程](server/eval/context-engineering.md) | 默认按规则折叠重复工具结果，超出预算再裁剪。局部修复时保留原始需求、目标日、相邻日期摘要和错误反馈，无需额外调用模型做摘要。 |
| [用户隔离与模型费用治理](server/eval/accounts.md) | 登录会话绑定任务所有者，HTTP 和 WebSocket 共用权限校验。提交前预留 Token，完成后按用量结算。PostgreSQL 下把幂等建单、预留和投递记录放在同一事务中。 |
| [断点恢复](server/eval/checkpoint.md) | 结合 JSONL 任务事件与磁盘 JSON 检查点，保存已完成的城市研究、累计 Token 用量和规划结果。服务重启后复用已保存的进度，适用于单实例独占数据目录。 |

**核验范围**覆盖景点身份和同日相邻景点间的已知路程。预算根据明细重算，门票、住宿与交通价格仍为估算。餐厅和酒店之间的移动、实时余票、景点开放时间尚未纳入完整核验。

## 评测结果

| 实验 | 样本与对照 | 观察结果 |
| --- | --- | --- |
| [地图并发实验](server/eval/map-load.md) | 每轮 100 个相同请求，共 10 轮，模拟地图上游 | 冷启动时上游调用从 1,000 次降至 **10 次**。每轮全部请求不同的对照组仍为 1,000 次。 |
| [路由配对回放](server/eval/route-results.md) | 8 种请求 × 3 轮，自动路由对比固定多 Agent | 平均 Token 从 20,991 降至 17,177，减少 **18.2%**。两组均有 **13/24** 份行程证据齐全。 |
| [上下文策略对照](server/eval/phase5-results.md) | 8 种请求 × 3 种策略，共 24 次真实模型规划 | 按需保留相比完整上下文，平均 Token 减少 **5.1%**，工具调用从 65 次降至 59 次。强压缩反而使平均 Token 增加 43%。 |

“证据齐全”要求行程通过硬性规则、所有景点均已核实，且应查路段都有耗时。以上为小样本实验。[新增请求实测](server/eval/route-live-results.md)中，切换至单 Agent 的 3 个请求里，证据齐全的行程从 2 份降至 1 份，节省用量时仍需关注路线覆盖。

[三组对照实验](server/eval/phase4-results.md) · [架构与设计取舍](server/eval/phase4-interview.md) · [评测复现指南](server/eval/README.md)

## 快速开始

准备支持工具调用的 OpenAI 兼容模型、高德 Web 服务 Key 和地图 JS API Key。首次运行时在仓库根目录复制配置文件，已有 `.env` 时直接编辑。

```bash
cp .env.example .env
```

| 配置 | 用途 |
| --- | --- |
| `LLM_API_KEY`、`LLM_BASE_URL`、`LLM_MODEL_ID` | 模型服务与默认模型 |
| `VITE_AMAP_WEB_KEY` | 后端高德地点、天气与路线查询 |
| `VITE_AMAP_WEB_JS_KEY`、`VITE_AMAP_SECURITY_JS_CODE` | 前端地图展示 |

默认启用账号登录，首次打开页面可注册普通账号。要使用设置页，请在首次启动前配置 `TRIP_ADMIN_PASSWORD` 初始化 `admin`，密码至少 12 位。公开部署前建议关闭自由注册、启用 HTTPS 并设置全站额度。旧匿名任务不会自动归入新账号。详见[权限和额度配置](server/eval/accounts.md)。

### Docker 部署

```bash
docker compose up -d --build
```

打开 [http://localhost:7860](http://localhost:7860)。

### 本地开发

使用 Node.js 22.19+，在仓库根目录打开两个终端，分别运行以下命令。可选安装 `uvx` 以连接高德 MCP 服务，连接不可用时仍可使用内置 REST 工具。

```bash
# 终端 1 · 后端
cd server
npm install
npm run dev
```

```bash
# 终端 2 · 前端
cd frontend
npm install
npm run dev
```

打开 [http://localhost:5173](http://localhost:5173)。Vite 将 API 请求代理到后端的 7860 端口。更多配置见 [环境变量示例](.env.example)。

### 可选的独立 Worker 部署

默认单机模式保留本地文件。需要独立调度规划任务时，可启用 [PostgreSQL + Redis / BullMQ 队列模式](server/eval/queue.md)。任务与待投递记录在同一事务写入，Worker 从检查点恢复进度，API 通过已提交事件推送状态。

### 可选的全链路监控

[监控部署与排查指南](server/eval/observability.md) 提供 OpenTelemetry、Prometheus、Grafana 和 Jaeger 配置。通过提交响应中的 `x-trace-id` 关联 API、排队、Worker、城市研究、工具与核验。预置看板展示排队耗时、模型用量、地图缓存命中与自动修复结果。

## 开发与测试

- [前端](frontend/) 使用 Vue 3 + Vite，通过 HTTP 和 WebSocket 展示行程时间线、地图与实时任务状态。
- [后端](server/src/) 使用 TypeScript、Fastify 和 Pi Agent SDK。业务规则与模型、地图和存储适配器分离，SQLite 保存偏好记忆与缓存。
- [Agent 路由](server/src/application/agent-route.ts) 支持 `auto`、`single`、`multi`。[上下文策略](server/src/adapters/pi/context.ts) 支持 `focused`、`full`、`compact`。

```bash
# 在仓库根目录运行
npm --prefix server test
npm --prefix frontend test
npm --prefix server run eval -- --fixture
npm --prefix server run eval:check
```

离线评测使用合成轨迹，可在没有地图和模型密钥的情况下检查回归。前端端到端测试另见 [Playwright 配置](frontend/playwright.config.ts)。

## 许可证

[GPL-2.0](LICENSE)
