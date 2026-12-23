/**
 * 端口（Ports）：应用层只依赖这些接口，不依赖 pi、高德、Fastify、SQLite。
 * 适配器在 `src/adapters/*` 中实现，测试可注入假实现。
 */

import type { Activity, TaskEvent, TaskSnapshot, TaskStatus, TaskStage, TripPlan, Usage } from "../contracts/index.ts";

/** 地图能力：高德适配器（MCP 或 REST）实现。 */
export interface Poi {
  id: string;
  name: string;
  city: string;
  district: string;
  address: string;
  location: { longitude: number; latitude: number };
}

export type RouteMode = "walking" | "driving" | "transit";
export interface MapProvider {
  findPois?(keywords: string, city: string): Promise<Poi[] | null>;
  routeMinutes?(from: Poi, to: Poi, mode: RouteMode): Promise<number | null>;
  readonly name: string;
  /** POI 文本搜索，返回原始文本（由 agent 侧提纯）。 */
  searchPoi(keywords: string, city: string): Promise<string>;
  /** 天气查询，返回原始文本。 */
  getWeather(city: string): Promise<string>;
  /** 地址转坐标；解析失败返回 null，绝不伪造默认坐标。 */
  geocode(address: string, city: string): Promise<{ longitude: number; latitude: number } | null>;
}

/** 外部内容搜索（小红书 / 浏览器搜索的替换点）。 */
export interface ContentSearchProvider {
  readonly name: string;
  searchAttractions(city: string, keywords: string, language: string): Promise<string>;
}

/** 单次 Agent 运行的结果。 */
export interface AgentRunResult {
  plan: TripPlan | null;
  partial?: import("../application/partial-plan.ts").PartialPlan;
  text: string;
  /** 会话文件（JSONL），用于断线恢复。 */
  sessionFile?: string;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface AgentRunnerOptions {
  plannerTokenBudget?: number;
  priorUsage?: Usage;
  completedCities?: import("../application/supervisor.ts").CityResearch[];
  onCityReady?: (city: import("../application/supervisor.ts").CityResearch) => void;
  request: unknown;
  taskId: string;
  memorySnippet?: string;
  research?: import("../application/supervisor.ts").CityResearch[];
  onEvent?: (event: TaskEvent) => void;
  onActivity?: (activity: Activity) => void;
  /** 累计 token 用量回调（每次模型响应后触发）。 */
  /** 每个模型回合只计一次费用，即使包含多次工具调用。 */
  onTurn?: (turn: {
    role?: "research" | "planner";
    city?: string;
    duration_ms: number;
    cache_read_tokens?: number;
    input_tokens: number;
    output_tokens: number;
    tools: string[];
    submissions: { plan: unknown; accepted: boolean; issues?: import("../domain/itinerary.ts").PlanIssue[] }[];
  }) => void;
  onUsage?: (usage: { inputTokens: number; outputTokens: number }) => void;
  signal?: AbortSignal;
  /** 父 span：LLM 回合与工具调用会挂在它下面。 */
  span?: Span;
}

/** Agent 执行端口：pi 适配器实现，测试用脚本化假实现。 */
export interface AgentRunner {
  run(options: AgentRunnerOptions): Promise<AgentRunResult>;
  dispose(): Promise<void>;
}

export interface TaskRecord {
  taskId: string;
  status: TaskStatus;
  stage: TaskStage;
  progress: number;
  message: string;
  activities: Activity[];
  /** 累计 token 用量。 */
  usage?: Usage;
  result?: unknown;
  error?: string;
  requestPayload?: unknown;
  createdAt: number;
  updatedAt: number;
}

/** 任务仓库：内存 + JSONL 事件日志（事件溯源）。 */
export interface TaskRepository {
  create(taskId: string, requestPayload: unknown): Promise<TaskRecord>;
  append(taskId: string, event: Omit<TaskEvent, "task_id" | "at"> & { at?: number }): Promise<TaskRecord | null>;
  get(taskId: string): Promise<TaskRecord | null>;
  snapshot(taskId: string): Promise<TaskSnapshot | null>;
  list(limit: number, owner?: string): Promise<TaskRecord[]>;
  /** 服务启动时把非终态任务标记为失败（后台协程已随进程消失）。 */
  reconcileOnStartup(): Promise<number>;
}

export interface MemoryItem {
  memoryId: string;
  content: string;
  source: string;
  weight: number;
  createTime: number;
  lastAccessTime: number;
}

/** 记忆存储端口：SQLite 或内存实现。 */
export interface MemoryStore {
  init(): Promise<void>;
  save(userId: string, item: MemoryItem): Promise<void>;
  /** 批量写回（衰减后的权重需要持久化）。 */
  saveMany?(userId: string, items: MemoryItem[]): Promise<void>;
  listAll(userId: string): Promise<MemoryItem[]>;
  delete(userId: string, memoryId: string): Promise<boolean>;
  clear(userId: string): Promise<void>;
}

/** 通用键值缓存端口（POI/天气/图片均复用）。 */
export interface CacheStore {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, ttlSeconds: number): Promise<void>;
}

/** 一条对话消息。 */
export interface ChatMessageRecord {
  role: "user" | "assistant";
  content: string;
  at: number;
}

/** 一个对话会话（按 plan 关联，按 user_id 隔离）。 */
export interface ConversationRecord {
  id: string;
  userId: string;
  planId?: string;
  title: string;
  updatedAt: number;
}

/** 对话持久化端口：SQLite 或内存实现。所有方法都必须校验 user_id。 */
export interface ConversationStore {
  init(): Promise<void>;
  createConversation(userId: string, planId?: string, title?: string): Promise<ConversationRecord>;
  getConversation(userId: string, conversationId: string): Promise<ConversationRecord | null>;
  listConversations(userId: string): Promise<ConversationRecord[]>;
  appendMessage(userId: string, conversationId: string, message: ChatMessageRecord): Promise<void>;
  listMessages(userId: string, conversationId: string, limit?: number): Promise<ChatMessageRecord[]>;
  deleteConversation(userId: string, conversationId: string): Promise<boolean>;
}

export interface Logger {
  debug(msg: string, extra?: Record<string, unknown>): void;
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
  error(msg: string, extra?: Record<string, unknown>): void;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** 一次可观测的操作（LLM 回合、工具调用、外部请求……）。 */
export interface Span {
  readonly spanId: string;
  readonly parentId?: string;
  readonly name: string;
  /** 记录属性（token 用量、重试次数、缓存命中……）。 */
  setAttribute(key: string, value: string | number | boolean): void;
  /** 结束 span；attributes 会与之前设置的值合并。 */
  end(attributes?: Record<string, string | number | boolean>): void;
}

/** 追踪端口：适配器可写 JSONL、导出 OTLP，或在测试里写入内存数组。 */
export interface Tracer {
  startSpan(name: string, parent?: Span, attributes?: Record<string, string | number | boolean>, start?:number): Span;
  /** 当前活跃 span（供深层调用自动挂到父 span 上）。 */
  currentSpan(): Span | undefined;
  inScope?<T>(span:Span,fn:()=>T):T;
  /** 在 span 作用域内执行。 */
  withSpan<T>(span: Span, fn: () => Promise<T> | T): Promise<T>;
}
