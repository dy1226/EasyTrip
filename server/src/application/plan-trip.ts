/**
 * 用例：生成旅行计划。
 *
 * 只依赖端口（TaskRepository / AgentRunner / MemoryManager），
 * 不关心 pi、高德或 HTTP。任务状态机与事件推送都在这里编排：
 *   queued -> running(initializing|collecting|planning|validating) -> completed | failed | cancelled
 */

import { initialState, validateResume, type Checkpoint, type CheckpointStore } from "./checkpoint.ts";
import type { AgentRunner, AgentRunnerOptions, MemoryStore, Span, TaskRepository, Tracer } from "../ports/index.ts";
import type { Activity, TaskEvent, TripPlan, TripRequest } from "../contracts/index.ts";
import type { MemoryManager } from "./memory-manager.ts";
import { mergeDay, retryContext, retryRequest, type PartialPlan } from "./partial-plan.ts";
import { checkPlan, validateTripRequest } from "../domain/itinerary.ts";
import { normalizeTripRequest } from "../contracts/index.ts";
import { runWithTracer, currentTracer } from "../adapters/observability/context.ts";

export type EventSink = (event: TaskEvent) => void;

export interface PlanTripDeps {
  ledger?: {
    reserve(id:string,user:string):Promise<void>;
    settle(id:string,usage?:{inputTokens:number;outputTokens:number}):Promise<void>;
  };
  tasks: TaskRepository;
  checkpoints?: CheckpointStore;
  enqueue?: (id: string, request: TripRequest, key?: string, traceparent?:string) => Promise<string>;
  persist?: (id: string, state: Checkpoint) => Promise<void>;
  agent: AgentRunner;
  memory: MemoryManager;
  /** 广播函数：WebSocket hub 注入。 */
  publish: EventSink;
  /** 单任务 token 预算；超出后中止任务。 */
  tokenBudget?: number;
  /** 可选的追踪器工厂：按任务创建（sink 写到 data/traces/{taskId}.jsonl）。 */
  tracerFactory?: (taskId: string, state?:Checkpoint) => Tracer;
}

const shutdown = Symbol("shutdown");

export class PlanTripUseCase {
  private readonly inflight = new Map<string, AbortController>();
  private stopping = false;
  private recovery?: Promise<void>;

  pauseForShutdown() {
    this.stopping = true;
    for (const controller of this.inflight.values()) controller.abort(shutdown);
  }

  resumeOnStartup() {
    return this.recovery ??= this.resumePending();
  }

  private async resumePending() {
    const { tasks, checkpoints } = this.deps;
    if (!checkpoints) return;
    // 串行恢复，避免重启时所有历史任务同时请求模型。
    for (const record of await tasks.list(Number.MAX_SAFE_INTEGER)) {
      if (this.stopping) return;
      const id = record.taskId;
      if (this.inflight.has(id)) continue;
      if (record.status !== "queued" && record.status !== "running") {
        this.clearCheckpoint(id);
        continue;
      }
      let state: Checkpoint | undefined;
      try {
        state = checkpoints.load(id);
        if (!state) throw Error("缺少检查点，请重新规划");
        const request = normalizeTripRequest(record.requestPayload);
        validateResume(state,id,request);
        if (validateTripRequest(request).length) throw Error("原始请求已失效");
        state.resumes++;
        checkpoints.save(id,state);
        await this.execute(id,request,state);
      } catch (error) {
        const message = error instanceof Error && /^(检查点|缺少检查点|已达到|原始请求)/.test(error.message)
          ? "无法自动恢复：" + error.message : "无法自动恢复，请检查任务记录和存储状态";
        await tasks.append(id,{ status:"failed",stage:"failed",progress:100,message,error:message,usage:state?.usage });
        await this.deps.ledger?.settle(id, state?.usage);
        this.clearCheckpoint(id);
      }
    }
  }

  private clearCheckpoint(id:string) {
    try { this.deps.checkpoints?.clear(id); }
    catch { console.warn("[checkpoint] 清理失败",id); }
  }

  constructor(private readonly deps: PlanTripDeps) {}

  /** 提交任务：校验请求、落盘、后台执行，立即返回 taskId。 */
  async submit(rawRequest: unknown, key?: string, traceparent?:string): Promise<{ taskId: string; request: TripRequest }> {
    const request = normalizeTripRequest(rawRequest);
    const errors = validateTripRequest(request);
    if (errors.length > 0) {
      throw new RequestValidationError(errors);
    }

    const taskId = crypto.randomUUID();
    if (this.deps.enqueue) return { taskId: await this.deps.enqueue(taskId, request, key, traceparent), request };
    const state = initialState(taskId,request);
    if(traceparent) state.traceparent=traceparent;
    await this.deps.ledger?.reserve(taskId,request.user_id);
    try {
      this.deps.checkpoints?.save(taskId,state);
      await this.deps.tasks.create(taskId, request);
    } catch (error) {
      this.clearCheckpoint(taskId);
      await this.deps.ledger?.settle(taskId);
      throw error;
    }
    // 异步执行：不阻塞 HTTP 响应。
    void this.execute(taskId, request, state).catch((error) => {
      console.error(`[plan-trip] 任务 ${taskId} 未捕获异常`, error);
    });
    return { taskId, request };
  }

  /** 后台执行任务。 */
  async execute(taskId: string, request: TripRequest, state = initialState(taskId,request)): Promise<void> {
    if (this.stopping || this.inflight.has(taskId)) return;
    const { tracerFactory } = this.deps;
    const controller = new AbortController();
    this.inflight.set(taskId, controller);
    // 累计 token 用量：成功、失败、取消的事件都带上，便于成本核算。
    const usage = state.usage;
    const tracer = tracerFactory?.(taskId,state);
    const taskSpan = tracer?.startSpan("task.execute", undefined, { task_id: taskId });
    // 把本任务的 tracer 放进异步上下文：共享适配器（高德、工具）里 currentTracer() 即可拿到。
    const runBody = () => this.executeBody(taskId, request, { controller, usage, taskSpan, state });
    return tracer ? runWithTracer(tracer, runBody) : runBody();
  }

  private async executeBody(
    taskId: string,
    request: TripRequest,
    ctx: { state: Checkpoint; controller: AbortController; usage: { inputTokens: number; outputTokens: number }; taskSpan?: Span },
  ): Promise<void> {
    const { tasks, agent, memory, publish } = this.deps;
    const { controller, usage, taskSpan, state } = ctx;
    taskSpan?.setAttribute("checkpoint.resumes", state.resumes);
    taskSpan?.setAttribute("checkpoint.saved_cities", state.cities.length);
    // SDK callbacks are synchronous. Serialize durable writes and wait before committing a result.
    let pending = Promise.resolve();
    let failure: unknown;
    const schedule = (write: () => Promise<unknown>) => {
      pending = pending.then(async () => {
        if (!failure) await write();
      }).catch(error => { failure = error; controller.abort(error); });
    };
    const save = () => {
      if (this.deps.persist) {
        const copy = structuredClone(state);
        schedule(() => {
          const span=tracer?.startSpan("checkpoint.save",taskSpan);
          const persist=()=>this.deps.persist!(taskId, copy);
          return tracer && span ? tracer.withSpan(span,persist) : persist();
        });
        return;
      }
      if (controller.signal.aborted) return;
      const span=this.deps.checkpoints && tracer?.startSpan("checkpoint.save",taskSpan);
      try { this.deps.checkpoints?.save(taskId,state); }
      catch { span?.setAttribute("failed",true);controller.abort(new Error("无法保存检查点")); }
      finally { span?.end(); }
    };
    const tracer = currentTracer();

    let terminalSaved = false;
    const push = async (event: Omit<TaskEvent, "task_id" | "at"> & { at?: number }) => {
      const record = await tasks.append(taskId, event);
      if (!record) return;
      terminalSaved = record.status !== "queued" && record.status !== "running";
      if(terminalSaved) await this.deps.ledger?.settle(taskId,usage);
      if(terminalSaved) taskSpan?.setAttribute("outcome",record.status);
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
        message: state.resumes ? `第 ${state.resumes} 次恢复，已保存 ${state.cities.length} 个城市的研究结果` : "正在初始化模型与工具...",
        usage: {...usage},
      });

      const memorySpan = state.result ? undefined : tracer?.startSpan("memory.buildPromptSnippet", taskSpan, { user_id: request.user_id });
      const memorySnippet = state.result ? undefined : tracer && memorySpan
        ? await tracer.withSpan(memorySpan, () => memory.buildPromptSnippet(request.user_id))
        : await memory.buildPromptSnippet(request.user_id);

      await push({
        status: "running",
        stage: "collecting",
        progress: 20,
        message: state.result ? "已恢复规划结果，正在复验..." : "正在搜集景点、天气与酒店信息...",
      });

      let tokenTotal = usage.inputTokens + usage.outputTokens;
      const budget = this.deps.tokenBudget ?? Number.POSITIVE_INFINITY;

      let planning = false;

      if (tokenTotal >= budget) throw Error("任务 Token 预算耗尽");
      const agentSpan = tracer?.startSpan("agent.run", taskSpan, { task_id: taskId, language: request.language });
      const runOptions: AgentRunnerOptions = {
        priorUsage: {...usage},
        completedCities: state.cities,
        onCityReady: city => {
          state.cities = [...state.cities.filter(c=>c.city!==city.city),structuredClone(city)];
          save();
        },
        request,
        taskId,
        memorySnippet,
        signal: controller.signal,
        span: agentSpan,
        onUsage: (delta: { inputTokens: number; outputTokens: number }) => {
          usage.inputTokens += delta.inputTokens;
          usage.outputTokens += delta.outputTokens;
          tokenTotal += delta.inputTokens + delta.outputTokens;
          save();
          if (tokenTotal > budget) {
            controller.abort();
          }
        },
        onEvent: (event: TaskEvent) => {
          if (event.stage !== "planning") return;
          planning = true;
          schedule(() => push({ status: "running", stage: "planning", progress: 50, message: "正在规划行程并核对资料…" }));
        },
        onActivity: (activity: Activity) => {
          const stage = planning ? "planning" : "collecting";
          schedule(() => push({
            status: "running",
            stage,
            progress: stage==="planning" ? 60 : 40,
            message: activity.phase === "start" ? `正在执行：${activity.label}` : `${activity.label} 完成`,
            activity,
          }));
        },
      };

      const run = async () => {
        controller.signal.throwIfAborted();
        return state.result ? { ...state.result, text: "" } : agent.run(runOptions);
      };
      const result = tracer && agentSpan ? await tracer.withSpan(agentSpan, run) : await run();
      if (!state.result && (result.plan || result.partial)) {
        state.result = {plan:result.plan,partial:result.partial};
        save();
      }
      await pending;
      controller.signal.throwIfAborted();

      await push({
        status: "running",
        stage: "validating",
        progress: 85,
        message: "正在校验行程结构与预算...",
      });

      if (!result.plan && result.partial) {
        await push({
          status: "partial", stage: "partial", progress: 100,
          message: `已保留有效行程，${result.partial.recovery.failed.length} 天需要重新规划`,
          result: { plan_id: taskId, data: result.partial }, usage,
        });
        return;
      }
      if (!result.plan) {
        throw new Error(`模型未能提交合法的行程计划。${result.text ? `模型输出：${result.text.slice(0, 400)}` : ""}`);
      }
      const { plan, issues } = checkPlan(result.plan, request);
      if (!plan) {
        throw new Error(`计划校验失败：${issues.slice(0, 6).map(i => i.message).join("、")}`);
      }

      // 记忆提取：只在成功后异步执行，失败不影响主流程。
      if (request.user_id) {
        void this.extractMemory(request, plan.overall_suggestions ?? "").catch(() => {});
      }

      const planId = taskId;
      await push({
        status: "completed",
        stage: "completed",
        progress: 100,
        message: "旅行计划生成完成！",
        result: { plan_id: planId, data: plan },
        usage,
      });
    } catch (error) {
      await pending;
      if (failure) throw failure;
      if (controller.signal.reason === shutdown || terminalSaved) return;
      if (usage.inputTokens + usage.outputTokens >= (this.deps.tokenBudget ?? Infinity)) {
        await push({ status: "failed", stage: "failed", progress: 100, message: "任务 Token 预算耗尽", error: "token 预算超限", usage });
        return;
      }
      if (controller.signal.aborted && controller.signal.reason?.name === "AbortError") {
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
      if (terminalSaved) this.clearCheckpoint(taskId);
      this.inflight.delete(taskId);
      if (!terminalSaved) taskSpan?.setAttribute("outcome",controller.signal.reason===shutdown?"paused":"interrupted");
      taskSpan?.setAttribute("token_total", usage.inputTokens + usage.outputTokens);
      taskSpan?.end();
    }
  }

  /** 同任务串行提交。先占用版本，再调用模型，避免重复点击造成重复计费。 */
  private readonly repairing = new Set<string>();

  async retryDay(taskId: string, index: number, version: number, userId: string, traceparent?:string, report?:(delta:{inputTokens:number;outputTokens:number})=>void) {
    if (this.repairing.has(taskId)) throw new RetryError(409, "该行程正在修复中");
    this.repairing.add(taskId);
    try {
      const { tasks, agent, publish } = this.deps;
      const record = await tasks.get(taskId);
      if (!record) throw new RetryError(404, "行程不存在");
      const request = normalizeTripRequest(record.requestPayload);
      if (request.user_id !== userId) throw new RetryError(404, "行程不存在");
      const partial = (record.result as { data?: PartialPlan })?.data;
      if (record.status !== "partial" || partial?.recovery?.version !== version)
        throw new RetryError(409, "行程已更新，请刷新后重试");
      const failed = partial.recovery.failed.find(f => f.day_index === index);
      if (!failed) throw new RetryError(400, "只能重试未完成的日期");
      const usage = { inputTokens: 0, outputTokens: 0 };
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(240_000)]);
      this.inflight.set(taskId, controller);
      let data: PartialPlan | TripPlan;
      let reason = "";
      try {
        const single = retryRequest(request, partial, index);
        const state=initialState(taskId,request);
        state.traceparent=traceparent;
        const tracer=this.deps.tracerFactory?.(taskId,state);
        const span=tracer?.startSpan("agent.retry_day",undefined,{task_id:taskId});
        const rerun=()=>agent.run({span,
          taskId: `${taskId}-v${version}-d${index}`, request: single, signal,
          memorySnippet: retryContext(request, partial, index),
          onUsage: (delta:{inputTokens:number;outputTokens:number}) => {
            report?.(delta);
            usage.inputTokens += delta.inputTokens;
            usage.outputTokens += delta.outputTokens;
            if (usage.inputTokens + usage.outputTokens >= (this.deps.tokenBudget ?? Infinity)) controller.abort();
          },
        });
        const retry=tracer && span?await runWithTracer(tracer,()=>tracer.withSpan(span,rerun)):await rerun();
        signal.throwIfAborted();
        const checked = checkPlan(retry.plan, single);
        if (!checked.plan) throw new Error("该日未通过复验，请重试");
        data = mergeDay(request, partial, checked.plan, index);
      } catch (error) {
        const preserved = structuredClone(partial);
        preserved.recovery.version++;
        reason = signal.aborted ? "本次重试已停止，已保留其他日期" :
          (error instanceof Error && /^(缺少与[前后]一城市|重算费用|该日未通过)/.test(error.message)
            ? error.message : "重试失败，已保留其他日期");
        preserved.recovery.failed.find(f => f.day_index === index)!.reason = reason;
        data = preserved;
      } finally {
        this.inflight.delete(taskId);
      }
      const status = "recovery" in data ? "partial" : "completed";
      const event: TaskEvent = {
        task_id: taskId, status, stage: status, progress: 100, at: Date.now(),
        message: reason || `第 ${index + 1} 天已重新规划`,
        result: { plan_id: taskId, data },
        usage: { inputTokens: (record.usage?.inputTokens ?? 0) + usage.inputTokens,
          outputTokens: (record.usage?.outputTokens ?? 0) + usage.outputTokens },
      };
      await tasks.append(taskId, event);
      publish(event);
      return { success: !reason, data, message: event.message };
    } finally {
      this.repairing.delete(taskId);
    }
  }

  cancel(taskId: string): boolean {
    const controller = this.inflight.get(taskId);
    if (!controller) return false;
    controller.abort();
    // 用户明确取消后，即使终态事件尚未写入也不允许重启再执行。
    this.clearCheckpoint(taskId);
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

export class RetryError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
