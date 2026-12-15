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
import { createPatchPlanTool, type PatchPlanController } from "./tools/patch-plan.ts";
import { createSubAgentTools, type SubAgentDeps } from "./tools/sub-agents.ts";
import { withCache } from "./tools/cached.ts";
import type { EasyTripExtension } from "./extensions/index.ts";
import { currentTracer } from "../observability/context.ts";
import type { CacheStore, ContentSearchProvider, MapProvider } from "../../ports/index.ts";
import { normalizeTripRequest, TripPlanSchema, type TripRequest } from "../../contracts/index.ts";
import { summarizePlan } from "../../application/chat.ts";

export interface PiAgentDeps {
  config: AppConfig;
  map: MapProvider;
  content: ContentSearchProvider;
  cache: CacheStore;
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
    const controller: SubmitPlanController = { submitted: null, attempts: 0 };

    const models = await createModelRuntime(config);

    const subAgentTools = createSubAgentTools({ map: this.deps.map, content: this.deps.content } satisfies SubAgentDeps)
      .map((tool) => withCache(tool, { cache: this.deps.cache, ttlSeconds: 6 * 3600, logger }));

    const extraTools = (this.deps.extraTools ?? []) as unknown as ToolDefinition[];
    const tools: ToolDefinition[] = [
      ...(subAgentTools as unknown as ToolDefinition[]),
      ...extraTools,
      createSubmitPlanTool(controller, request) as unknown as ToolDefinition,
    ];

    const resourceLoader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: resolve(config.dataDir, "agent"),
      // noExtensions 只关掉"文件级"扩展；extensionFactories 是内联工厂，始终加载。
      noExtensions: true,
      extensionFactories: this.deps.extensions ?? [],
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
    const usage = { inputTokens: 0, outputTokens: 0 };
    // 从异步上下文里取本任务的 tracer（由用例层 runWithTracer 注入）。
    const tracer = currentTracer();
    // 取消语义：AbortSignal 一旦触发就中断当前 pi 会话（session.abort 会等会话空闲）。
    const onAbort = () => {
      logger.info(`[agent] 任务 ${taskId} 收到取消信号，中断会话`);
      void session.abort().catch(() => {});
    };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });

    const unsubscribe = session.subscribe((event) => {
      if (event.type === "turn_end") {
        // 累计每个助手回合的 token 用量，供预算控制使用。
        const message = (event as { message?: { usage?: { input?: number; output?: number } } }).message;
        const input = message?.usage?.input ?? 0;
        const output = message?.usage?.output ?? 0;
        if (input > 0 || output > 0) {
          usage.inputTokens += input;
          usage.outputTokens += output;
          options.onUsage?.({ inputTokens: input, outputTokens: output });
          const turnSpan = tracer?.startSpan("llm.turn", options.span, { input_tokens: input, output_tokens: output });
          turnSpan?.setAttribute("input_tokens", input);
          turnSpan?.setAttribute("output_tokens", output);
          turnSpan?.end();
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
      const prompt = buildPlannerUserPrompt({
        cities: request.cities,
        startDate: request.start_date,
        endDate: request.end_date,
        travelDays: request.travel_days,
        transportation: request.transportation,
        accommodation: request.accommodation,
        preferences: request.preferences,
        freeText: request.free_text_input,
        language: request.language,
        memorySnippet: options.memorySnippet,
      });
      await session.prompt(prompt);
      await session.waitForIdle();
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      unsubscribe();
    }

    const lastAssistant = collectAssistantText(session);
    const plan: TripPlan | null = controller.submitted;

    if (!plan) {
      logger.warn(`[agent] 未获得提交的计划（提交尝试 ${controller.attempts} 次）`);
    }

    const result: AgentRunResult = {
      plan,
      text: lastAssistant,
      sessionFile: sessionManager.getSessionFile(),
      usage,
    };
    session.dispose();
    return result;
  }

  async dispose(): Promise<void> {}

  /**
   * 对话式局部修改：把 patch_trip_plan 工具交给 agent，
   * 由模型根据用户的一句话决定改哪一天、改什么。
   */
  async runChatPatch(input: {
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

    const controller: PatchPlanController = { plan: parsed.data, applied: 0, attempts: 0 };
    const tools: ToolDefinition[] = [
      createPatchPlanTool(controller, input.request) as unknown as ToolDefinition,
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

    const onAbort = () => {
      logger.info("[agent:patch] 收到取消信号，中断会话");
      void session.abort().catch(() => {});
    };
    if (input.signal?.aborted) onAbort();
    else input.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const transcript = input.history
        .slice(-6)
        .map((item) => `${item.role === "assistant" ? "助手" : "用户"}：${item.content}`)
        .join("\n");
      const prompt = [
        `【当前行程】\n${summarizePlan(controller.plan)}`,
        `【完整行程 JSON】\n${JSON.stringify(controller.plan)}`,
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
