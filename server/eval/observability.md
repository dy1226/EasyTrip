# 第十阶段 · 从一次请求定位规划耗时

新建行程时，API 返回的 `x-trace-id` 是查找本次请求的入口。使用首次提交的 ID。若重复提交命中了幂等键，新 HTTP 请求有自己的 ID，原任务继续沿用首次提交的链路。Jaeger 也可以按 `task.id` 标签搜索。手动单日重试对应一次新请求。

## 启动可选监控栈

先按[队列模式](queue.md)配置模型、高德与 PostgreSQL，在根目录的 .env 中再设置 `GRAFANA_PASSWORD`。执行以下命令。

```bash
docker compose -f compose.queue.yaml -f compose.monitor.yaml up -d --build
```

- [Grafana](http://localhost:3000) 用 admin 和自设密码登录，打开 EasyTrip 规划看板。Prometheus 和 Jaeger 数据源随容器加载。
- [Prometheus Targets](http://localhost:9090/targets) 应能看到 API 和每个 Worker。内部端口 9464 每 10 秒抓取一次。DNS 刷新后才会显示新增实例。
- [Jaeger](http://localhost:16686) 查看 easytrip-api 和 easytrip-worker。示例使用内存存储，重启 Jaeger 会丢失链路。

也可以只用 Node.js。设置 `TRIP_METRICS_PORT=9464`，访问 http://127.0.0.1:9464/metrics 即可检查 Prometheus 文本。同机 API 与 Worker 应使用不同的端口。默认绑定 127.0.0.1，容器内可用 `TRIP_METRICS_HOST` 调整。配置 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` 为可达的 OTLP/HTTP JSON 接收地址，包含 /v1/traces 路径。两个进程都需要配置接收地址。两个开关都未设置时保留原有本地 JSONL 追踪，不开放指标端口。

## 看一条链路

```text
POST /api/trip/plan
└─ queue.wait
   └─ task.execute
      ├─ memory.buildPromptSnippet
      ├─ agent.run
      │  ├─ agent.route
      │  ├─ agent.research × 城市
      │  │  ├─ llm.turn
      │  │  └─ map.lookup → amap/v3/...
      │  ├─ agent.context / llm.turn / tool.*
      │  └─ plan.verify → map.lookup
      └─ checkpoint.save
```

API 将 W3C traceparent 写入任务检查点，BullMQ 只携带任务 ID。Worker 认领后从 PostgreSQL 读取上下文。首次等待含数据库落盘、Outbox 调度、队列及认领开销，跨主机部署需要时钟同步。单机模式没有 queue.wait。断点恢复在原始链路下生成新的执行节点，不重复计算首次排队时间。未开启追踪时创建的旧任务可单独起一条链路。

## 排查顺序

| 现象 | 查看位置 | 如何解读 |
| --- | --- | --- |
| 提交很快但结果很慢 | 排队与执行 P95 | 先区分等待 Worker 和执行耗时。首次排队只统计已开始执行的任务，尚未认领的积压不会计入。 |
| 规划轮次增加 | llm.turn、agent.context、plan.verify | 回合时间包含工具阶段，不能与工具耗时相加。查看校验问题数、重交次数和是否只修复一天。 |
| 外部请求增多 | map.lookup 的 cache.source、地图请求与合并面板 | l1、l2 为直接命中，joined 为等待同一请求。地图缓存比例按直接命中数除以命中、合并和加载总数计算，重试另计。仅覆盖内置 REST 适配器。 |
| 任务结果有异常 | task.execute 的 outcome、checkpoint.resumes | 按执行尝试统计。暂停与中断分开记录，不能把执行尝试数直接当作唯一任务数。 |
| 看板空白 | Targets 和 /metrics | 确认已生成样本并完成至少两次采集。稀疏流量下查看累计值和单条 Trace，避免把无样本理解为零延迟。 |

Prometheus 标签只使用路由模板、角色、工具类别和有限状态等维度。外部追踪仅导出允许的属性，不包含原始提示词、用户标识、完整地点、HTTP 查询参数、密钥和错误正文。任务 ID 出现在追踪中，不作为指标标签。原有本地日志可能包含业务信息，需要单独管理访问和保留时间。外部追踪异步批量发送，进程强制退出前未发出的节点可能丢失。

## 验证

在 server 目录执行 `npm test -- test/unit/telemetry.test.ts`。测试会启动临时 HTTP 接收端，核对 OTLP 父子关系、实际指标端口、异常状态和并行作用域。配置专用 TEST_DATABASE_URL、TEST_REDIS_URL 后执行 `npm test -- test/e2e/queue.test.ts`，通过独立 API 子进程、真实 PostgreSQL 和 BullMQ 校验同一 Trace ID。测试使用模拟 Agent，无需付费模型。
