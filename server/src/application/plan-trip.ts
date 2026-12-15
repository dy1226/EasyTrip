/**
 * 用例：生成旅行计划。
 *
 * 只依赖端口（TaskRepository / AgentRunner / MemoryManager），
 * 不关心 pi、高德或 HTTP。任务状态机与事件推送都在这里编排：
 *   queued -> running(initializing|collecting|planning|validating) -> completed | failed | cancelled
 */

import type { AgentRunner, MemoryStore, Span, TaskRepository, Tracer } from "../ports/index.ts";
import type { Activity, TaskEvent, TripRequest } from "../contracts/index.ts";
import type { MemoryManager } from "./memory-manager.ts";
import { validateTripRequest } from "../domain/itinerary.ts";
import { TripPlanSchema, normalizeTripRequest } from "../contracts/index.ts";
import { runWithTracer, currentTracer } from "../adapters/observability/context.ts";

export type EventSink = (event: TaskEvent) => void;

export interface PlanTripDeps {
  tasks: TaskRepository;
  agent: AgentRunner;
  memory: MemoryManager;
  /** 广播函数：WebSocket hub 注入。 */
  publish: EventSink;
  /** 单任务 token 预算；超出后中止任务。 */
  tokenBudget?: number;
  /** 可选的追踪器工厂：按任务创建（sink 写到 data/traces/{taskId}.jsonl）。 */
  tracerFactory?: (taskId: string) => Tracer;
}

const inflight = new Map<string, AbortController>();

export class PlanTripUseCase {
  constructor(private readonly deps: PlanTripDeps) {}

  /** 提交任务：校验请求、落盘、后台执行，立即返回 taskId。 */
  async submit(rawRequest: unknown): Promise<{ taskId: string; request: TripRequest }> {
    const request = normalizeTripRequest(rawRequest);
    const errors = validateTripRequest(request);
    if (errors.length > 0) {
      throw new RequestValidationError(errors);
    }

    const taskId = crypto.randomUUID();
    await this.deps.tasks.create(taskId, request);
    // 异步执行：不阻塞 HTTP 响应。
    void this.execute(taskId, request).catch((error) => {
      console.error(`[plan-trip] 任务 ${taskId} 未捕获异常`, error);
    });
    return { taskId, request };
  }

  /** 后台执行任务。 */
  async execute(taskId: string, request: TripRequest): Promise<void> {
    const { tasks, agent, memory, publish, tracerFactory } = this.deps;
    const controller = new AbortController();
    inflight.set(taskId, controller);
    // 累计 token 用量：成功、失败、取消的事件都带上，便于成本核算。
    const usage = { inputTokens: 0, outputTokens: 0 };
    const tracer = tracerFactory?.(taskId);
    const taskSpan = tracer?.startSpan("task.execute", undefined, { task_id: taskId });
    // 把本任务的 tracer 放进异步上下文：共享适配器（高德、工具）里 currentTracer() 即可拿到。
    const runBody = () => this.executeBody(taskId, request, { controller, usage, taskSpan });
    return tracer ? runWithTracer(tracer, runBody) : runBody();
  }

  private async executeBody(
    taskId: string,
    request: TripRequest,
    ctx: { controller: AbortController; usage: { inputTokens: number; outputTokens: number }; taskSpan?: Span },
  ): Promise<void> {
    const { tasks, agent, memory, publish } = this.deps;
    const { controller, usage, taskSpan } = ctx;
    const tracer = currentTracer();

    const push = async (event: Omit<TaskEvent, "task_id" | "at"> & { at?: number }) => {
      const record = await tasks.append(taskId, event);
      if (!record) return;
      publish({
        task_id: taskId,
        status: record.status,
        stage: record.stage,
        progress: record.progress,
        message: record.message,
        activity: event.activity,
        error: record.error,
        usage: record.usage,
        result: event.result,
        at: event.at ?? Date.now(),
      });
    };

    try {
      await push({
        status: "running",
        stage: "initializing",
        progress: 10,
        message: "正在初始化模型与工具...",
      });

      const memorySpan = tracer?.startSpan("memory.buildPromptSnippet", taskSpan, { user_id: request.user_id });
      const memorySnippet = tracer && memorySpan
        ? await tracer.withSpan(memorySpan, () => memory.buildPromptSnippet(request.user_id))
        : await memory.buildPromptSnippet(request.user_id);

      await push({
        status: "running",
        stage: "collecting",
        progress: 20,
        message: "正在并行搜集景点、天气与酒店信息...",
      });

      let tokenTotal = 0;
      const budget = this.deps.tokenBudget ?? Number.POSITIVE_INFINITY;
      let overBudget = false;

      const agentSpan = tracer?.startSpan("agent.run", taskSpan, { task_id: taskId, model: request.language });
      const runOptions = {
        request,
        taskId,
        memorySnippet,
        signal: controller.signal,
        span: agentSpan,
        onUsage: (delta: { inputTokens: number; outputTokens: number }) => {
          usage.inputTokens += delta.inputTokens;
          usage.outputTokens += delta.outputTokens;
          tokenTotal += delta.inputTokens + delta.outputTokens;
          if (!overBudget && tokenTotal > budget) {
            overBudget = true;
            controller.abort();
          }
        },
        onActivity: (activity: Activity) => {
          void push({
            status: "running",
            stage: "collecting",
            progress: 40,
            message: activity.phase === "start" ? `正在执行：${activity.label}` : `${activity.label} 完成`,
            activity,
          });
        },
      };

      const result = tracer && agentSpan
        ? await tracer.withSpan(agentSpan, () => agent.run(runOptions))
        : await agent.run(runOptions);

      if (overBudget) {
        await push({
          status: "failed",
          stage: "failed",
          progress: 100,
          message: `已超出单任务 token 预算（${budget}），任务已中止`,
          error: `token 预算超限：已用约 ${tokenTotal}`,
          usage,
        });
        return;
      }

      if (controller.signal.aborted) {
        await push({ status: "cancelled", stage: "cancelled", progress: 100, message: "任务已取消", usage });
        return;
      }

      await push({
        status: "running",
        stage: "validating",
        progress: 85,
        message: "正在校验行程结构与预算...",
      });

      if (!result.plan) {
        throw new Error(`模型未能提交合法的行程计划。${result.text ? `模型输出：${result.text.slice(0, 400)}` : ""}`);
      }
      const parsed = TripPlanSchema.safeParse(result.plan);
      if (!parsed.success) {
        throw new Error(`计划结构不合法：${parsed.error.issues.map((i) => i.path.join(".")).slice(0, 6).join("、")}`);
      }

      // 记忆提取：只在成功后异步执行，失败不影响主流程。
      if (request.user_id) {
        void this.extractMemory(request, parsed.data.overall_suggestions ?? "").catch(() => {});
      }

      const planId = taskId;
      await push({
        status: "completed",
        stage: "completed",
        progress: 100,
        message: "旅行计划生成完成！",
        result: { plan_id: planId, data: parsed.data },
        usage,
      });
    } catch (error) {
      // 取消导致的失败应当记为 cancelled，而不是 failed。
      if (controller.signal.aborted) {
        await push({ status: "cancelled", stage: "cancelled", progress: 100, message: "任务已取消", usage });
        return;
      }
      const message = (error as Error).message || "未知错误";
      await push({
        status: "failed",
        stage: "failed",
        progress: 100,
        message: `生成失败：${message}`,
        error: message,
        request_payload: request,
        usage,
      });
    } finally {
      inflight.delete(taskId);
      taskSpan?.setAttribute("token_total", usage.inputTokens + usage.outputTokens);
      taskSpan?.end();
    }
  }

  cancel(taskId: string): boolean {
    const controller = inflight.get(taskId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  /**
   * 偏好提取：这里做保守的规则式提取（从显式偏好与自由文本中取），
   * 不额外调用 LLM，避免一次规划产生两次费用；后续可替换为 LLM 提取。
   */
  private async extractMemory(request: TripRequest, suggestions: string): Promise<void> {
    const memory = this.deps.memory;
    const userId = request.user_id;
    if (!userId) return;
    for (const preference of request.preferences) {
      await memory.add(userId, `偏好：${preference}`, "trip_request", 5);
    }
    const text = request.free_text_input.trim();
    if (text.length >= 4 && text.length <= 100) {
      await memory.add(userId, `自由需求：${text}`, "trip_request", 4.5);
    }
    if (suggestions.length >= 6 && suggestions.length <= 100) {
      await memory.add(userId, `行程建议：${suggestions}`, "plan_suggestion", 3);
    }
  }
}

export class RequestValidationError extends Error {
  constructor(public readonly errors: string[]) {
    super(errors.join("；"));
    this.name = "RequestValidationError";
  }
}
