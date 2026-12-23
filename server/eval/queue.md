# 第八阶段 · 可靠规划任务队列

EasyTrip 默认使用 `TRIP_ROLE=local`。原有 JSONL 任务、文件检查点和本地启动恢复流程继续可用。队列模式面向新建行程，将 API 和规划 Worker 分成两个进程。已有历史记录不会自动迁移，切换回原有配置和数据目录即可继续使用原记录。不要让两种模式同时执行同一份待恢复任务。

## 启动

在仓库根目录配置已有的模型与高德环境变量，并在 `.env` 中设置 `POSTGRES_PASSWORD`。Compose 将密码嵌入连接串，建议用随机十六进制字符串。若已启动原版服务，先释放 7860 端口。

```bash
docker compose -f compose.queue.yaml up -d --build
docker compose -f compose.queue.yaml logs -f api worker
# 可选，扩为两个 Worker
docker compose -f compose.queue.yaml up -d --scale worker=2
```

打开 http://localhost:7860 。数据库和 Redis 仅供 Compose 内部连接。默认每个 Worker 同时处理 3 个规划任务，可用 `TRIP_WORKER_CONCURRENCY` 在 1～64 间设置。两台各 3 个即最多 6 个，不是全局限制。

也可使用现成的 PostgreSQL 和 Redis。在 server 目录执行 `npm ci`，为两个进程提供相同的 `DATABASE_URL` 和 `REDIS_URL`。使用独立的数据库和 Redis 库，避免不同环境共享默认队列 `easytrip-plan`。首次启动需在目标 schema 创建表和索引的权限。

```powershell
# 终端一
$env:TRIP_ROLE = "api"
npm start
# 终端二
$env:TRIP_ROLE = "worker"
npm start
```

## 一次任务如何执行

1. API 校验并规范化请求。在一次 PostgreSQL 事务中写入任务快照与初始检查点、序号 1 的事件、Outbox 待投递记录。成功响应表示数据库已经接收任务。
2. API 每 500 毫秒检查到期记录，单批最多 50 条，使用行锁和 SKIP LOCKED 分配投递工作。仅把任务 ID 发送至 BullMQ。任务终态前每 10 秒重新检查，固定 jobId 让队列合并仍存在的任务，Redis 丢失待执行消息后可重新投递。
3. Worker 用条件更新认领 30 秒租约，每 3 秒续约一次。每次写入都核对租约令牌和有效期。取消任务会立即封锁后续写入，执行中的模型请求可能到下次心跳才停止。
4. 城市研究、已报告用量和规划结果按顺序写入 JSONB 检查点。Worker 中断后需等待租约释放或到期及 BullMQ 重新调度。接管时校验请求指纹、24 小时期限、最多两次恢复及剩余额度。已保存的完整结果直接进入复验。
5. 每次提交事件时同步更新快照和序号。终态事务同时清除检查点、租约和 Outbox 记录。WebSocket 首次读取快照与序号，随后每 500 毫秒从数据库读取增量。断线重连获取新快照。
6. 单日手动修复仍在 API 内执行，先认领 partial 状态任务，再检查版本，避免多进程同时修复。它不进入 BullMQ，也没有单独的断点恢复。

## 幂等请求

队列模式支持在 `POST /api/trip/plan` 中发送可选的 `Idempotency-Key`，长度 1～128 个可见 ASCII 字符。客户端为一次操作生成随机键，网络重试沿用该键。相同 user_id、相同键和相同规范化请求返回原 task_id。换请求内容复用同一键返回 409。缺省不去重。默认从登录会话确定 user_id，幂等键只用于识别重复请求。

## 验证

针对专用测试 PostgreSQL 和 Redis 设置 `TEST_DATABASE_URL`、`TEST_REDIS_URL`，在 server 目录执行以下命令。未配置时集成测试跳过，CI 使用独立服务运行。测试创建随机 schema 和队列，结束时清理该 schema。模型使用固定样本，不需要付费密钥。

```bash
npm run typecheck
npm test -- test/e2e/queue.test.ts
npm test -- --coverage
```

用例覆盖并发幂等、租约过期与旧写入拒绝、已存结果复验、子进程异常退出、取消与修复互斥、Redis 消息丢失后重新投递，以及跨进程 HTTP 和 WebSocket。崩溃用例主动将租约时间调到过期，验证接管逻辑，不测实际恢复延迟。

## 使用边界

- 队列按至少一次投递设计。已发出但尚未记录的外部调用可能重复计费。BullMQ 只重试抛出的执行异常，业务验收失败按原有修复策略处理。
- 规划任务、事件、检查点、投递记录、账号、登录会话和用量账本存入 PostgreSQL。对话、偏好和模型会话继续使用原有存储。地图 REST 查询使用[共享缓存](map-load.md)。单机 Compose 共享数据卷，多主机部署仍需处理这些状态。修改模型或地图配置后重启 API 和 Worker 保持一致。
- 默认开启[账号认证与额度管理](accounts.md)，API 和 Worker 应使用一致的配置。按连接轮询事件适合小规模使用，大量 WebSocket 连接需单独评估数据库负载。
