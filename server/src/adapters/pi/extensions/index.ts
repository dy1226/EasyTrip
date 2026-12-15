/**
 * pi 扩展：横切关注点用扩展承载，而不是散落在业务代码里或改框架源码。
 *
 * 本项目的扩展：
 *  - guard：工具白名单，未知工具直接阻断；
 *  - rateLimit：按工具名的令牌桶限速（高德 QPS 限制）；
 *  - memory：每次组装上下文时注入 TOP-K 用户偏好；
 *  - observability：记录轮次、工具调用与 finish 统计（traceId 由日志上下文携带）。
 *
 * 注意：缓存不是扩展能做好的事（tool_call 只能阻断、不能替换结果），
 * 因此缓存在工具层用 `withCache` 包装器实现，见 `tools/cached.ts`。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { TokenBucket } from "../../amap/limiter.ts";
import type { Clock, Logger } from "../../../ports/index.ts";

export interface ExtensionDeps {
  clock: Clock;
  logger: Logger;
  /** 允许调用的工具名；不在其中的工具一律阻断。 */
  allowedTools: readonly string[];
  /** 每个工具每秒允许的调用次数；缺省不限。 */
  rateLimits?: Record<string, number>;
  /** 记忆片段提供者：返回注入上下文的偏好文本。 */
  memorySnippet?: () => Promise<string>;
}

/** 工具白名单：阻断未知工具（防提示注入诱导模型调用危险工具）。 */
export function guardExtension(pi: ExtensionAPI, deps: ExtensionDeps): void {
  const allowed = new Set(deps.allowedTools);
  pi.on("tool_call", async (event) => {
    if (!allowed.has(event.toolName)) {
      deps.logger.warn(`[guard] 阻断未知工具 ${event.toolName}`);
      return { block: true, reason: `工具 ${event.toolName} 不在允许列表中` };
    }
    return;
  });
}

/** 限速：同一工具的调用串行排队，保证不超过 QPS。 */
export function rateLimitExtension(pi: ExtensionAPI, deps: ExtensionDeps): void {
  const buckets = new Map<string, TokenBucket>();
  pi.on("tool_call", async (event) => {
    const limit = deps.rateLimits?.[event.toolName];
    if (!limit) return;
    let bucket = buckets.get(event.toolName);
    if (!bucket) {
      bucket = new TokenBucket(limit, limit, deps.clock);
      buckets.set(event.toolName, bucket);
    }
    await bucket.acquire();
    return;
  });
}

/** 记忆注入：在每次 LLM 调用前把用户偏好作为一条系统消息插入。 */
export function memoryExtension(pi: ExtensionAPI, deps: ExtensionDeps): void {
  pi.on("context", async (event) => {
    if (!deps.memorySnippet) return;
    const snippet = await deps.memorySnippet();
    if (!snippet) return;
    const messages = [
      { role: "user" as const, content: [{ type: "text" as const, text: snippet }], timestamp: deps.clock.now() },
      ...event.messages,
    ];
    return { messages };
  });
}

/** 可观测性：轮次、工具结果与结束统计。 */
export function observabilityExtension(pi: ExtensionAPI, deps: ExtensionDeps): void {
  const starts = new Map<string, number>();
  pi.on("turn_start", () => {
    deps.logger.debug("[agent:turn]");
  });
  pi.on("tool_call", (event) => {
    starts.set(event.toolCallId, deps.clock.now());
    deps.logger.info(`[tool:start] ${event.toolName}`, { toolCallId: event.toolCallId });
  });
  pi.on("tool_result", (event) => {
    const startedAt = starts.get(event.toolCallId) ?? deps.clock.now();
    starts.delete(event.toolCallId);
    deps.logger.info(`[tool:end] ${event.toolName}`, {
      toolCallId: event.toolCallId,
      isError: event.isError,
      durationMs: deps.clock.now() - startedAt,
    });
  });
  pi.on("agent_end", () => {
    deps.logger.info("[agent:end]");
  });
}

export type EasyTripExtension = (pi: ExtensionAPI) => void;

export function createExtensions(deps: ExtensionDeps): EasyTripExtension[] {
  return [
    (pi) => guardExtension(pi, deps),
    (pi) => rateLimitExtension(pi, deps),
    (pi) => memoryExtension(pi, deps),
    (pi) => observabilityExtension(pi, deps),
  ];
}
