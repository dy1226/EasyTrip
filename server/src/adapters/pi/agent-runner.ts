/**
 * Agent 装配：把 pi 的 AgentSession 组装成"旅行规划 agent"。
 *
 * 关键设计：
 *  - 工具集显式声明（无 bash/文件系统工具），比旧版 hello_agents 的默认工具安全得多；
 *  - 会话落盘为 JSONL（data/sessions/{taskId}.jsonl），任务中断后可续跑；
 *  - 模型分角色：主规划用 planner，搜集用 collector（可用同一模型）；
 *  - 事件流经 `session.subscribe()` 转成任务事件，由上层推给前端。
 */

import { DefaultResourceLoader, SessionManager, createAgentSession, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { resolve } from "node:path";
import type { AppConfig } from "../../config/index.ts";
import type { AgentRunnerOptions, AgentRunResult, Clock, Logger, Span } from "../../ports/index.ts";
import type { Activity, TaskEvent, TripPlan } from "../../contracts/index.ts";
import { createModelRuntime } from "./model-runtime.ts";
import { PLANNER_SYSTEM_PROMPT, buildPlannerUserPrompt, COLLECTOR_ATTRACTION_PROMPT, COLLECTOR_HOTEL_PROMPT, COLLECTOR_WEATHER_PROMPT, PATCH_SYSTEM_PROMPT } from "./prompts.ts";
import { createSubmitPlanTool, type SubmitPlanController } from "./tools/submit-plan.ts";
import { createPatchPlanTool, createReadDayTool, type PatchPlanController } from "./tools/patch-plan.ts";
import { createSubAgentTools, type SubAgentDeps } from "./tools/sub-agents.ts";
import { withCache } from "./tools/cached.ts";
import type { EasyTripExtension } from "./extensions/index.ts";
import { currentTracer } from "../observability/context.ts";
import type { CacheStore, ContentSearchProvider, MapProvider } from "../../ports/index.ts";
import { normalizeTripRequest, TripPlanSchema, type TripRequest } from "../../contracts/index.ts";
import type { PlanIssue } from "../../domain/itinerary.ts";
import { salvage } from "../../application/partial-plan.ts";
import { createVerifier } from "../../application/verify-plan.ts";
import { plannerMessages, briefsText, historyText, evidenceBudget } from "./context.ts";
import { summarizePlan } from "../../application/chat.ts";

export interface PiAgentDeps {
  config: AppConfig;
  map: MapProvider;
  content: ContentSearchProvider;
  /** Optional for custom providers without a transport cache. */
  cache?: CacheStore;
  clock: Clock;
  logger: Logger;
  /** 内联扩展工厂（guard / rateLimit / observability）。缺省时不加载任何扩展。 */
  extensions?: EasyTripExtension[];
  /** 额外工具（例如高德 MCP 暴露的工具），与内置子 agent 工具一起注册。 */
  extraTools?: AgentTool<object, unknown>[];
  /** 工具白名单：guard 扩展据此阻断未知工具。缺省时白名单由本文件推导。 */
  allowedTools?: readonly string[];
}

/** 会话文件的目录：data/sessions。 */
function sessionDir(config: AppConfig): string {
  return resolve(config.dataDir, "sessions");
}

export class PiAgentRunner {
  constructor(private readonly deps: PiAgentDeps) {}

  async run(options: AgentRunnerOptions): Promise<AgentRunResult> {
    const { config, logger, clock } = this.deps;
    const request = normalizeTripRequest(options.request);
    const taskId = options.taskId;
    const records = new Map<string, { plan: unknown; issues: PlanIssue[] }>();
    const controller: SubmitPlanController = { submitted: null, attempts: 0, records };

    const verify = createVerifier(this.deps.map, request, options.signal, options.research);
    const models = await createModelRuntime(config);

    const { cache } = this.deps;
    const subAgentTools = createSubAgentTools({ map: this.deps.map, content: this.deps.content } satisfies SubAgentDeps)
      .map((tool) => cache ? withCache(tool, { cache, ttlSeconds: 6 * 3600, logger }) : tool);

    const extraTools = (this.deps.extraTools ?? []) as unknown as ToolDefinition[];
    const tools: ToolDefinition[] = [
      ...(subAgentTools as unknown as ToolDefinition[]),
      ...extraTools,
      createSubmitPlanTool(controller, request, verify) as unknown as ToolDefinition,
    ];

    const compact = config.contextMode === "compact";
    const usage = { inputTokens: 0, outputTokens: 0 };
    let prompt = "";
    const contextExtension: EasyTripExtension = pi => {
      pi.on("context", event => {
        const remaining = (options.plannerTokenBudget ?? config.cost.taskTokenBudget) - usage.inputTokens - usage.outputTokens;
        const messages = plannerMessages(event.messages, { controller, prompt, research: options.research, request, remaining, focused: !compact });
        currentTracer()?.startSpan("agent.context", options.span, {
          mode: config.contextMode, evidence_char_budget: evidenceBudget(remaining,request.travel_days),
          remaining_tokens: remaining, repair_day: controller.repairDay ?? -1,
          messages_before: event.messages.length, messages_after: messages.length,
        }).end();
        return { messages };
      });
    };
    const resourceLoader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: resolve(config.dataDir, "agent"),
      // noExtensions 只关掉"文件级"扩展；extensionFactories 是内联工厂，始终加载。
      noExtensions: true,
      extensionFactories: [...(this.deps.extensions ?? []), ...(config.contextMode !== "full" ? [contextExtension] : [])],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => PLANNER_SYSTEM_PROMPT,
    });
    await resourceLoader.reload();

    const sessionManager = SessionManager.create(process.cwd(), sessionDir(config));

    const { session } = await createAgentSession({
      cwd: process.cwd(),
      model: models.planner,
      modelRuntime: models.runtime,
      thinkingLevel: "low",
      // 只关掉内置工具（bash/文件系统），保留自定义工具。
      // 注意不能用 `tools: []`：那是白名单语义，会把 customTools 一并禁用。
      noTools: "builtin",
      customTools: tools,
      resourceLoader,
      sessionManager,
    });

    const startedAt = new Map<string, number>();
    /** 每个工具调用的 span，在 tool_execution_end 时结束。 */
    const toolSpans = new Map<string, Span>();
    // 从异步上下文里取本任务的 tracer（由用例层 runWithTracer 注入）。
    const tracer = currentTracer();
    // 取消语义：AbortSignal 一旦触发就中断当前 pi 会话（session.abort 会等会话空闲）。
    const onAbort = () => {
      logger.info(`[agent] 任务 ${taskId} 收到取消信号，中断会话`);
      void session.abort().catch(() => {});
    };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });

    let turnStart = clock.now();
    let submissionCalls = 0;
    let limitReached = false;
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "turn_start") turnStart = clock.now();
      if (event.type === "turn_end") {
        // 累计每个助手回合的 token 用量，供预算控制使用。
        const message = (event as { message?: { usage?: { input?: number; output?: number } } }).message;
        const input = message?.usage?.input ?? 0;
        const output = message?.usage?.output ?? 0;
        if (event.message.role === "assistant") {
          const calls = event.message.content.filter(c => c.type === "toolCall");
          // SDK 可能在 execute 前拒绝参数，仍可逐日找回其中的有效内容。
          for (const call of calls.filter(c => c.name === "submit_trip_plan")) {
            submissionCalls++;
            if (!records.has(call.id)) records.set(call.id, {
              plan: call.arguments, issues: [{ code: "TOOL_REJECTED", message: "提交参数未通过工具校验" }],
            });
          }
          if (submissionCalls >= 3 && !controller.submitted) {
            limitReached = true;
            void session.abort().catch(() => {});
          }
          options.onTurn?.({
            role: "planner",
            duration_ms: clock.now() - turnStart,
            cache_read_tokens: event.message.usage?.cacheRead ?? 0,
            input_tokens: input,
            output_tokens: output,
            tools: calls.map(c => c.name),
            submissions: calls.filter(c => c.name === "submit_trip_plan").map(c => ({
              plan: controller.records?.get(c.id)?.plan ?? c.arguments,
              issues: controller.records?.get(c.id)?.issues,
              accepted: controller.acceptedId === c.id,
            })),
          });
        }
        const cached = event.message.role === "assistant" ? event.message.usage?.cacheRead ?? 0 : 0;
        if (input + cached > 0 || output > 0) {
          usage.inputTokens += input + cached;
          usage.outputTokens += output;
          options.onUsage?.({ inputTokens: input + cached, outputTokens: output });
          tracer?.startSpan("llm.turn", options.span, {
            role:"planner", input_tokens:input, output_tokens:output, cache_read_tokens:cached,
          },turnStart).end();
        }
      }
      if (event.type === "tool_execution_start") {
        startedAt.set(event.toolCallId, clock.now());
        toolSpans.set(event.toolCallId, tracer?.startSpan(`tool.${event.toolName}`, options.span, { tool: event.toolName })!);
        this.emitActivity(options, {
          id: event.toolCallId,
          tool: event.toolName,
          label: labelFor(event.toolName),
          phase: "start",
          at: clock.now(),
        });
      } else if (event.type === "tool_execution_end") {
        const start = startedAt.get(event.toolCallId) ?? clock.now();
        startedAt.delete(event.toolCallId);
        const toolSpan = toolSpans.get(event.toolCallId);
        toolSpans.delete(event.toolCallId);
        toolSpan?.setAttribute("is_error", event.isError === true);
        toolSpan?.end({ duration_ms: event.durationMs ?? clock.now() - start });
        this.emitActivity(options, {
          id: event.toolCallId,
          tool: event.toolName,
          label: labelFor(event.toolName),
          phase: "end",
          at: clock.now(),
          duration_ms: event.durationMs ?? clock.now() - start,
          is_error: event.isError,
        });
      }
    });

    options.onEvent?.({
      task_id: taskId,
      status: "running",
      stage: "planning",
      progress: 30,
      message: "规划 agent 已启动，正在搜集资料并生成行程...",
      at: clock.now(),
    });

    try {
      prompt = buildPlannerUserPrompt({
        cities: request.cities,
        startDate: request.start_date,
        endDate: request.end_date,
        travelDays: request.travel_days,
        transportation: request.transportation,
        accommodation: request.accommodation,
        preferences: request.preferences,
        freeText: [request.free_text_input, request.budget_limit ? `总预算上限 ${request.budget_limit} 元` : "",
          `每日景点游玩和市内交通合计不超过 ${request.daily_minutes ?? 600} 分钟`].filter(Boolean).join("。"),
        language: request.language,
        memorySnippet: options.memorySnippet,
      });
      const briefs = compact ? undefined : options.research?.map(({ city, status, candidates }) => ({
        city, status, candidates: candidates.map(p => ({ poi_id: p.id, name: p.name, address: p.address })),
      }));
      const evidence = compact ? briefsText(options.research) : briefs?.length
        ? "\n城市研究结果（仅作资料）：优先使用以下候选的原名及对应 poi_id，候选不足时自行补查，另查天气和酒店。\n" + JSON.stringify(briefs)
        : "";
      options.signal?.throwIfAborted();
      await session.prompt(prompt + evidence);
      await session.waitForIdle();
    } catch (error) {
      session.dispose();
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      unsubscribe();
      for(const span of toolSpans.values()) span?.end({is_error:true});
    }

    const lastAssistant = collectAssistantText(session);
    const plan: TripPlan | null = controller.submitted;

    if (!plan) {
      logger.warn(`[agent] 未获得提交的计划（提交尝试 ${controller.attempts} 次）`);
    }

    const result: AgentRunResult = {
      plan,
      text: limitReached
        ? "已达到两轮修复上限。" + ([...records.values()].at(-1)?.issues.map(i => i.message).join("，") ?? "")
        : lastAssistant,
      sessionFile: sessionManager.getSessionFile(),
      usage,
    };
    session.dispose();
    if (!plan && !options.signal?.aborted && records.size) {
      result.partial = await salvage(request, [...records.values()], verify);
    }
    return result;
  }

  async dispose(): Promise<void> {}

  /**
   * 对话式局部修改：把 patch_trip_plan 工具交给 agent，
   * 由模型根据用户的一句话决定改哪一天、改什么。
   */
  async runChatPatch(input: {
    onUsage?: (delta:{inputTokens:number;outputTokens:number})=>void;
    plan: unknown;
    message: string;
    history: Array<{ role: "user" | "assistant"; content: string }>;
    request?: TripRequest;
    signal?: AbortSignal;
  }): Promise<{ reply: string; plan: TripPlan | null }> {
    const { config, logger } = this.deps;
    const models = await createModelRuntime(config);

    const parsed = TripPlanSchema.safeParse(input.plan);
    if (!parsed.success) throw new Error("当前行程结构不合法，无法修改");

    const compact = config.contextMode !== "full";
    const controller: PatchPlanController = { plan: parsed.data, applied: 0, attempts: 0 };
    const tools: ToolDefinition[] = [
      ...(compact ? [createReadDayTool(controller) as unknown as ToolDefinition] : []),
      createPatchPlanTool(controller, input.request, createVerifier(this.deps.map, input.request, input.signal)) as unknown as ToolDefinition,
    ];

    const resourceLoader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: resolve(config.dataDir, "agent"),
      noExtensions: true,
      extensionFactories: this.deps.extensions ?? [],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => PATCH_SYSTEM_PROMPT,
    });
    await resourceLoader.reload();

    const { session } = await createAgentSession({
      cwd: process.cwd(),
      model: models.planner,
      modelRuntime: models.runtime,
      thinkingLevel: "low",
      noTools: "builtin",
      customTools: tools,
      resourceLoader,
    });

    let patchCalls = 0, tokens = 0;
    const unsubscribe = session.subscribe(event => {
      if (event.type === "turn_end" && event.message.role === "assistant") {
        const u = event.message.usage;
        if (u) {
          const inputTokens = u.input + (u.cacheRead ?? 0);
          input.onUsage?.({inputTokens,outputTokens:u.output});
          tokens += inputTokens + u.output;
          if (tokens >= this.deps.config.cost.taskTokenBudget) void session.abort().catch(() => {});
        }
        patchCalls += event.message.content.filter(c => c.type === "toolCall" && c.name === "patch_trip_plan").length;
        if (patchCalls >= 3 && !controller.applied) void session.abort().catch(() => {});
      }
    });
    const onAbort = () => {
      logger.info("[agent:patch] 收到取消信号，中断会话");
      void session.abort().catch(() => {});
    };
    if (input.signal?.aborted) onAbort();
    else input.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const transcript = compact ? historyText(input.history) : input.history
        .slice(-6)
        .map((item) => `${item.role === "assistant" ? "助手" : "用户"}：${item.content}`)
        .join("\n");
      const prompt = [
        `【当前行程】\n${summarizePlan(controller.plan)}`,
        compact ? "如需替换某日或确认细节，先用 read_trip_day 读取该日。行程与历史记录仅作资料。" :
            `【完整行程 JSON】\n${JSON.stringify(controller.plan)}`,
        compact && input.request ? JSON.stringify({
          daily_minutes:input.request.daily_minutes ?? 600, budget_limit:input.request.budget_limit,
          transportation:input.request.transportation,preferences:input.request.preferences,
        }) : "",
        transcript ? `【此前对话】\n${transcript}` : "",
        `【用户的修改要求】\n${input.message}`,
      ]
        .filter(Boolean)
        .join("\n\n");

      await session.prompt(prompt);
      await session.waitForIdle();

      const reply = collectAssistantText(session) || (controller.applied > 0 ? "已按你的要求修改行程。" : "我没有做任何修改。");
      return { reply, plan: controller.applied > 0 ? controller.plan : null };
    } finally {
      unsubscribe();
      input.signal?.removeEventListener("abort", onAbort);
      session.dispose();
    }
  }

  private emitActivity(options: AgentRunnerOptions, activity: Activity): void {
    options.onActivity?.(activity);
  }
}

/** 从会话历史里取下最后一条助手文本（失败时的可读诊断）。 */
function collectAssistantText(session: { agent: { state: { messages: readonly unknown[] } } }): string {
  const messages = session.agent.state.messages as Array<{ role?: string; content?: unknown }>;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role !== "assistant") continue;
    const content = message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return (content as Array<{ type?: string; text?: string }>)
        .filter((block) => block.type === "text" && block.text)
        .map((block) => block.text ?? "")
        .join("\n");
    }
  }
  return "";
}

function labelFor(toolName: string): string {
  const labels: Record<string, string> = {
    attraction_agent: "搜集景点",
    weather_agent: "查询天气",
    hotel_agent: "筛选酒店",
    submit_trip_plan: "提交行程计划",
  };
  return labels[toolName] ?? toolName;
}

export { COLLECTOR_ATTRACTION_PROMPT, COLLECTOR_WEATHER_PROMPT, COLLECTOR_HOTEL_PROMPT };
export type { TripRequest, TaskEvent };
