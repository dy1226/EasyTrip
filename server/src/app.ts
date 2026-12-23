/**
 * 组装根（composition root）：唯一知道"具体实现"的地方。
 * 所有依赖在这里实例化并注入用例；测试只需替换这里的实现。
 */

import { Accounts } from "./adapters/persistence/accounts.ts";
import { registerAuth } from "./adapters/web/auth.ts";
import Fastify from "fastify";
import { configuredTelemetry } from "./adapters/observability/telemetry.ts";
import type { Checkpoint } from "./application/checkpoint.ts";
import { TaskRuntime } from "./adapters/queue/task-runtime.ts";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig, type AppConfig } from "./config/index.ts";
import { createLogger, SystemClock } from "./adapters/system.ts";
import { MapTraffic, mapRedis } from "./adapters/amap/traffic.ts";
import { AmapRestClient } from "./adapters/amap/amap-rest.ts";
import { AmapMcpServer } from "./adapters/amap/amap-mcp.ts";
import { AmapPoiSearchProvider, BrowserSearchProvider } from "./adapters/browser/browser-search.ts";
import { FileCheckpoints } from "./adapters/persistence/checkpoints.ts";
import { JsonlTaskRepository } from "./adapters/persistence/task-repository.ts";
import {
  SqliteCacheStore,
  SqliteConversationStore,
  SqliteMemoryStore,
} from "./adapters/persistence/sqlite-stores.ts";
import { InMemoryConversationStore } from "./adapters/persistence/in-memory-conversation-store.ts";
import { MemoryManager, InMemoryStore } from "./application/memory-manager.ts";
import { PlanTripUseCase } from "./application/plan-trip.ts";
import { createChatUseCase } from "./application/chat.ts";
import { TripSupervisor } from "./application/supervisor.ts";
import { createResearcher } from "./adapters/pi/research.ts";
import { PiAgentRunner } from "./adapters/pi/agent-runner.ts";
import { createExtensions } from "./adapters/pi/extensions/index.ts";
import { WsHub } from "./adapters/web/ws-hub.ts";
import { registerRoutes } from "./adapters/web/routes.ts";
import { createJsonlSink, createTracer } from "./adapters/observability/tracer.ts";
import type { AgentRunner, ConversationStore, MemoryStore } from "./ports/index.ts";
import type { AgentTool } from "@earendil-works/pi-agent-core";

export interface AppContext {
  config: AppConfig;
  app: ReturnType<typeof Fastify>;
  agent: AgentRunner;
  mcp: AmapMcpServer;
  close(): Promise<void>;
}

export async function createApp(
  overrides: {
    queueName?: string;
    skipTaskReconciliation?: boolean;
    config?: AppConfig;
    memoryStore?: MemoryStore;
    conversationStore?: ConversationStore;
  } = {},
): Promise<AppContext> {
  const config = overrides.config ?? loadConfig();
  const logger = createLogger(config.logLevel);
  const clock = new SystemClock();

  const memoryStore =
    overrides.memoryStore ??
    (process.env.NODE_ENV === "test" ? new InMemoryStore() : new SqliteMemoryStore(config));
  await memoryStore.init();
  const memory = new MemoryManager(memoryStore, config, clock, logger);

  const conversations =
    overrides.conversationStore ??
    (process.env.NODE_ENV === "test" ? new InMemoryConversationStore() : new SqliteConversationStore(config));
  await conversations.init();

  const role = process.env.TRIP_ROLE ?? "local";
  if (!["local", "api", "worker"].includes(role)) throw Error("TRIP_ROLE 应为 local、api 或 worker");
  if (role !== "local" && (!process.env.DATABASE_URL || !process.env.REDIS_URL))
    throw Error("队列模式必须配置 DATABASE_URL 和 REDIS_URL");

  const redisUrl = process.env.AMAP_CACHE_REDIS_URL || (role !== "local" ? process.env.REDIS_URL : undefined);
  const redis = redisUrl ? mapRedis(redisUrl, logger) : undefined;
  const traffic = new MapTraffic(clock, config.amap.qps, {
    redis,
    disk: !redis && config.amap.cacheEnabled ? new SqliteCacheStore(config) : undefined,
    enabled: config.amap.cacheEnabled,
    capacity: config.amap.capacity,
  });
  const map = new AmapRestClient(config, clock, logger, traffic);
  const content = new BrowserSearchProvider({ enabled: false }, logger);
  // 默认景点来源：高德 POI；浏览器搜索保留接口位。
  const poiSearch = new AmapPoiSearchProvider(map);

  const mcp = new AmapMcpServer(config, logger);
  // MCP 连接失败会返回空数组，自动降级到 REST 通道，不影响服务启动。
  const mcpTools = await mcp.connect();
  const agentTools = [...mcpTools] as AgentTool<object, unknown>[];
  const extensions = createExtensions({
    clock,
    logger,
    allowedTools: [
      "attraction_agent",
      "weather_agent",
      "hotel_agent",
      "submit_trip_plan",
      "patch_trip_plan",
      "read_trip_day",
      ...mcpTools.map((tool) => tool.name),
    ],
    // REST attempts are throttled after cache lookup, including retries.
  });
  const planner = new PiAgentRunner({
    config,
    map,
    content: poiSearch,
    clock,
    logger,
    extensions,
    extraTools: agentTools,
  });

  const agent = new TripSupervisor(planner, createResearcher(config, map), {
    mode: config.agentMode,
    concurrency: 3,
    timeoutMs: 45_000,
    tokenBudget: config.cost.taskTokenBudget,
  });

  const hub = new WsHub();
  const telemetry = configuredTelemetry(role, traffic);
  const shared = {
    agent,
    memory,
    tokenBudget: config.cost.taskTokenBudget,
    tracerFactory: (taskId: string, state?: Checkpoint) =>
      createTracer({
        clock,
        logger,
        observer: telemetry?.observer(taskId, state),
        sink: createJsonlSink(resolve(config.dataDir, "traces", `${taskId}.jsonl`)),
      }),
  };
  const runtime =
    role === "local"
      ? undefined
      : new TaskRuntime(process.env.DATABASE_URL!, process.env.REDIS_URL!, shared, overrides.queueName);
  const tasks = runtime?.tasks ?? new JsonlTaskRepository(config);
  const accounts = process.env.TRIP_AUTH_ENABLED === "false" ? undefined :
    new Accounts(config.dataDir, shared.tokenBudget, runtime?.tasks.db);
  await accounts?.init();
  if (runtime) runtime.tasks.accounts = accounts;
  else await accounts?.reconcile(tasks);
  const planTrip = new PlanTripUseCase({
    ...shared,
    ledger: runtime ? undefined : accounts,
    tasks,
    enqueue: runtime?.tasks.enqueue.bind(runtime.tasks),
    checkpoints: runtime ? undefined : new FileCheckpoints(config.dataDir),
    publish: (event) => hub.publish(event),
  });
  const chat = createChatUseCase({
    config,
    logger,
    conversations,
    patchPlan: (input) => planner.runChatPatch(input),
  });

  const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });
  telemetry?.attach(app);
  await app.register(cors, { origin: config.corsOrigins, credentials: true });
  await app.register(websocket);

  // 生产模式：同一进程托管前端构建产物（frontend/dist）。
  const frontendDist = resolve(process.cwd(), "..", "frontend", "dist");
  if (existsSync(frontendDist)) {
    await app.register(fastifyStatic, { root: frontendDist, wildcard: false });
    app.setNotFoundHandler((request, reply) => {
      if (request.method === "GET" && !request.url.startsWith("/api")) {
        return reply.sendFile("index.html");
      }
      return reply.code(404).send({ success: false, message: "Not Found" });
    });
    logger.info(`[web] 托管前端静态资源: ${frontendDist}`);
  }

  const watchSession = await registerAuth(app, accounts, tasks, config.corsOrigins);
  await registerRoutes(app, {
    accounts, watchSession,
    config,
    tasks,
    planTrip,
    telemetry,
    runtime,
    memory,
    hub,
    logger,
    chat,
    conversations,
    onSettingsChanged: async () => {
      logger.info("[settings] 运行时配置已更新（新任务使用新配置）");
    },
  });

  await telemetry?.listen();
  if (runtime)
    await runtime.start(role === "worker" ? "worker" : "api", Number(process.env.TRIP_WORKER_CONCURRENCY ?? 3));
  if (!runtime && !overrides.skipTaskReconciliation)
    app.addHook("onListen", async () => {
      void planTrip.resumeOnStartup().catch((err) => logger.error("[checkpoint] 恢复失败", err));
    });

  return {
    config,
    app,
    agent,
    mcp,
    async close() {
      planTrip.pauseForShutdown();
      await runtime?.close();
      await agent.dispose();
      await mcp.close();
      redis?.disconnect();
      await app.close();
      accounts?.close();
      await telemetry?.close();
    },
  };
}
