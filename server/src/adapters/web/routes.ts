/**
 * HTTP + WebSocket 路由：与旧版 Python FastAPI 的接口路径保持一致（/api/...），
 * 前端只需切换后端地址即可。
 */

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppConfig } from "../../config/index.ts";
import type { ConversationStore, TaskRepository } from "../../ports/index.ts";
import type { PlanTripUseCase } from "../../application/plan-trip.ts";
import { RequestValidationError, RetryError } from "../../application/plan-trip.ts";
import type { MemoryManager } from "../../application/memory-manager.ts";
import type { ChatPayload, ChatResult } from "../../application/chat.ts";
import type { WsHub } from "./ws-hub.ts";
import type { Logger } from "../../ports/index.ts";
import { HistoryItemSchema, TripRequestSchema } from "../../contracts/index.ts";

import type { TaskRuntime } from "../queue/task-runtime.ts";

import type { Telemetry } from "../observability/telemetry.ts";
import { owner, type registerAuth } from "./auth.ts";
import { QuotaError, type Accounts, type Usage } from "../persistence/accounts.ts";
export interface RouteDeps {
  accounts?:Accounts;
  watchSession?:Awaited<ReturnType<typeof registerAuth>>;
  telemetry?:Telemetry;
  runtime?: TaskRuntime;
  config: AppConfig;
  tasks: TaskRepository;
  planTrip: PlanTripUseCase;
  memory: MemoryManager;
  hub: WsHub;
  logger: Logger;
  /** 设置热更新后重建 agent / MCP 的回调。 */
  onSettingsChanged?: () => Promise<void>;
  chat: (payload: ChatPayload) => Promise<ChatResult>;
  /** 对话持久化（缺省时 /api/chat 退化为无状态）。 */
  conversations?: ConversationStore;
}

export async function registerRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  app.get("/api/health", async () => ({ status: "ok", service: "EasyTrip pi", version: "0.1.0" }));

  // ---- 旅行计划 ----
  app.post("/api/trip/plan", async (request, reply) => {
    try {
      const parsed = TripRequestSchema.partial().safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ success: false, message: parsed.error.issues.map((i) => i.message).join("；") });
      }
      const key=request.headers["idempotency-key"];
      if(key!==undefined && (typeof key!=="string" || !/^[!-~]{1,128}$/.test(key)))
        return reply.code(400).send({success:false,message:"幂等键须为 1 至 128 个可见 ASCII 字符"});
      const { taskId } = await deps.planTrip.submit(request.body,key,deps.telemetry?.parent(request));
      deps.telemetry?.submitted(request,taskId);
      return reply.send({ success: true, message: "任务已提交", task_id: taskId });
    } catch (error) {
      if (error instanceof QuotaError) return reply.code(429).send({success:false,message:error.message});
      if (error instanceof RetryError) return reply.code(error.status).send({success:false,message:error.message});
      if (error instanceof RequestValidationError) {
        return reply.code(400).send({ success: false, message: error.message, errors: error.errors });
      }
      if (error instanceof z.ZodError) {
        return reply.code(400).send({ success: false, message: error.issues.map((i) => i.message).join("；") });
      }
      deps.logger.error(`[route] /api/trip/plan 失败: ${(error as Error).message}`);
      return reply.code(500).send({ success: false, message: (error as Error).message });
    }
  });

  app.get<{ Params: { taskId: string } }>("/api/trip/status/:taskId", async (request, reply) => {
    const snapshot = await deps.tasks.snapshot(request.params.taskId);
    if (!snapshot) return reply.code(404).send({ success: false, message: "任务不存在" });
    return reply.send({ success: true, data: snapshot });
  });

  app.post<{ Params: { taskId: string } }>("/api/trip/cancel/:taskId", async (request) => {
    const cancelled = deps.runtime ? await deps.runtime.tasks.cancel(request.params.taskId) : deps.planTrip.cancel(request.params.taskId);
    return { success: cancelled, message: cancelled ? "已请求取消" : "任务不在执行中" };
  });

  app.post<{ Params: { taskId: string } }>("/api/trip/retry-day/:taskId", async (request, reply) => {
    const body = z.object({
      day_index: z.number().int().nonnegative(), version: z.number().int().positive(),
      user_id: z.string().max(128).default(""),
    }).safeParse(request.body);
    if (!body.success || !z.string().uuid().safeParse(request.params.taskId).success)
      return reply.code(400).send({ success: false, message: "无效的行程编号、日期或版本" });
    try {
      const run = (report?:(delta:Usage)=>void) => (deps.runtime ?? deps.planTrip).retryDay(
        request.params.taskId, body.data.day_index, body.data.version, body.data.user_id,deps.telemetry?.parent(request),report);
      return await (deps.accounts ? deps.accounts.meter(body.data.user_id,"retry",run) : run());
    } catch (error) {
      if (error instanceof RetryError) return reply.code(error.status).send({ success: false, message: error.message });
      throw error;
    }
  });

  app.get("/api/trip/history", async (_request, reply) => {
    const records = await deps.tasks.list(100,owner(_request));
    const history = records
      .filter((record) => (record.status === "completed" || record.status === "partial") && record.result)
      .map((record) => {
        const result = record.result as { plan_id?: string; data?: { city?: string; cities?: string[]; start_date?: string; end_date?: string; days?: unknown[]; overall_suggestions?: string } };
        const data = result.data ?? {};
        return HistoryItemSchema.parse({
          partial: record.status === "partial",
          plan_id: result.plan_id ?? record.taskId,
          task_id: record.taskId,
          city: data.city ?? "",
          cities: data.cities ?? [],
          start_date: data.start_date ?? "",
          end_date: data.end_date ?? "",
          travel_days: data.days?.length ?? 0,
          updated_at: new Date(record.updatedAt).toISOString(),
          overall_suggestions: data.overall_suggestions ?? "",
        });
      });
    return reply.send({ success: true, data: history });
  });

  app.get<{ Params: { planId: string } }>("/api/trip/history/:planId", async (request, reply) => {
    const record = await deps.tasks.get(request.params.planId);
    const result = record?.result as { plan_id?: string; data?: unknown } | undefined;
    if (!record || !result?.data) return reply.code(404).send({ success: false, message: "计划不存在" });
    return reply.send({ success: true, data: result.data, plan_id: result.plan_id ?? record.taskId });
  });

  // WebSocket：快照先行 + 增量订阅。
  app.get<{ Params: { taskId: string } }>("/api/trip/ws/:taskId", { websocket: true }, async (socket, request) => {
    const taskId = request.params.taskId;
    deps.watchSession?.(request,socket);
    const client = socket as unknown as { send(data: string): void; close(): void };
    if(deps.runtime) {
      // Read the cursor and snapshot together, then replay only committed events after it.
      const repo=deps.runtime.tasks;
      let closed=false;
      let timer:NodeJS.Timeout|undefined;
      const stop=()=>{closed=true;clearTimeout(timer);};
      socket.once("close",stop);
      socket.once("error",stop);
      let seq="0";
      const poll=async()=>{
        try {
          if(seq==="0"){
            const first=await repo.readSnapshot(taskId);
            if(closed) return;
            if(!first){client.close();return;}
            deps.hub.sendSnapshot(client,first.snapshot);
            seq=first.seq;
          }
          const rows=await repo.eventsAfter(taskId,seq);
          if(closed) return;
          for(const row of rows){
            client.send(JSON.stringify({type:"event",data:row.event}));
            seq=row.seq;
          }
          timer=setTimeout(poll,500);
        } catch {stop(); client.close();}
      };
      await poll();
      return;
    }
    const snapshot = await deps.tasks.snapshot(taskId);
    if (!snapshot) {
      client.send(JSON.stringify({ type: "error", data: { message: "任务不存在" } }));
      client.close();
      return;
    }
    deps.hub.sendSnapshot(client, snapshot);
    const unsubscribe = deps.hub.subscribe(taskId, client);
    socket.on("close", unsubscribe);
    socket.on("error", unsubscribe);
  });

  // ---- 对话 ----
  app.post("/api/chat", async (request, reply) => {
    const body = (request.body ?? {}) as ChatPayload;
    if (typeof body.message!=="string" || !body.message.trim()) return reply.code(400).send({ success: false, message: "消息不能为空" });
    if (body.message.length > 4096) return reply.code(400).send({success:false,message:"单条消息最多 4096 字符"});
    let originalRequest: ChatPayload["request"];
    if (body.mode === "patch" && body.plan_id) {
      if (!z.string().uuid().safeParse(body.plan_id).success)
        return reply.code(400).send({ success: false, response: "行程编号无效" });
      const task = await deps.tasks.get(body.plan_id);
      const parsed = TripRequestSchema.safeParse(task?.requestPayload);
      if (!parsed.success || parsed.data.user_id !== (body.user_id ?? ""))
        return reply.code(404).send({ success: false, response: "无法取得原始行程请求" });
      if (task?.status === "partial") return reply.code(409).send({ success: false, response: "请先修复失败日期" });
      originalRequest = parsed.data;
    }
    const run = (onUsage?:(delta:Usage)=>void) => deps.chat({
      onUsage,
      request: originalRequest,
      message: body.message,
      plan: body.plan,
      history: body.history,
      language: body.language,
      user_id: body.user_id,
      conversation_id: body.conversation_id,
      mode: body.mode,
    });
    const result = await (deps.accounts ?
      deps.accounts.meter(owner(request)!,body.mode==="patch"?"patch":"chat",run) : run());
    return reply.send(result);
  });

  // 对话历史（按 user_id 隔离）。
  app.get<{ Querystring: { user_id?: string } }>("/api/chat/conversations", async (request) => {
    const userId = request.query.user_id ?? "";
    if (!userId || !deps.conversations) return { success: true, data: [] };
    return { success: true, data: await deps.conversations.listConversations(userId) };
  });

  app.get<{ Params: { id: string }; Querystring: { user_id?: string } }>(
    "/api/chat/conversations/:id/messages",
    async (request, reply) => {
      const userId = request.query.user_id ?? "";
      if (!deps.conversations) return { success: true, data: [] };
      const conversation = await deps.conversations.getConversation(userId, request.params.id);
      if (!conversation) return reply.code(404).send({ success: false, message: "对话不存在或无权访问" });
      return { success: true, data: await deps.conversations.listMessages(userId, request.params.id, 100) };
    },
  );

  app.delete<{ Params: { id: string }; Querystring: { user_id?: string } }>(
    "/api/chat/conversations/:id",
    async (request) => {
      const userId = request.query.user_id ?? "";
      if (!deps.conversations) return { success: true, message: "已删除" };
      const removed = await deps.conversations.deleteConversation(userId, request.params.id);
      return { success: removed, message: removed ? "已删除" : "未找到" };
    },
  );

  // ---- 设置 ----
  app.get("/api/settings", async () => ({ success: true, data: deps.config.getPublicSettings() }));

  app.put("/api/settings", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const updated = deps.config.applyRuntimeSettings(body);
    try {
      await deps.onSettingsChanged?.();
    } catch (error) {
      deps.logger.warn(`[settings] 重建连接失败: ${(error as Error).message}`);
    }
    return reply.send({ success: true, message: "设置已更新", data: updated });
  });

  // ---- 记忆 ----
  app.get<{ Querystring: { user_id?: string } }>("/api/memory", async (request) => {
    const userId = request.query.user_id ?? "";
    if (!userId) return { success: true, data: [] };
    const items = await deps.memory.list(userId);
    return { success: true, data: items };
  });

  app.delete<{ Params: { memoryId: string }; Querystring: { user_id?: string } }>(
    "/api/memory/:memoryId",
    async (request) => {
      const removed = await deps.memory.delete(request.query.user_id ?? "", request.params.memoryId);
      return { success: removed, message: removed ? "已删除" : "未找到" };
    },
  );

  app.delete<{ Querystring: { user_id?: string } }>("/api/memory", async (request) => {
    await deps.memory.clear(request.query.user_id ?? "");
    return { success: true, message: "已清空" };
  });
}
