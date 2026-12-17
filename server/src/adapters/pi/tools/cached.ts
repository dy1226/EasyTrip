/**
 * 工具包装器：给纯查询工具加结果缓存（按工具名 + 参数哈希，TTL 可配）。
 *
 * 为什么不用扩展做：pi 扩展的 tool_call 只能阻断调用，无法替换工具结果；
 * 缓存需要"命中直接返回、未命中执行后写回"，因此放在工具层。
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { CacheStore, Logger } from "../../../ports/index.ts";

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

function extractText(result: { content: unknown }): string {
  const content = result.content;
  if (!Array.isArray(content)) return "";
  return (content as Array<{ type?: string; text?: string }>)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

export function withCache<TParams extends object>(
  tool: AgentTool<TParams, unknown>,
  options: { cache: CacheStore; ttlSeconds: number; logger: Logger },
): AgentTool<TParams, unknown> {
  return {
    ...tool,
    execute: async (toolCallId, params, signal, onUpdate) => {
      // 取消检查放在包装层：命中缓存也不该在任务已取消后继续"假装"执行。
      if (signal?.aborted) {
        return { content: [{ type: "text", text: `已取消，未执行 ${tool.name}` }], details: {}, isError: true };
      }
      const key = `tool:v2:${tool.name}:${stableStringify(params)}`;
      const cached = await options.cache.get<string>(key);
      if (cached !== null) {
        options.logger.debug(`[cache:hit] ${tool.name}`);
        return { content: [{ type: "text", text: cached }], details: { cached: true } };
      }
      if (signal?.aborted) {
        return { content: [{ type: "text", text: `已取消，未执行 ${tool.name}` }], details: {}, isError: true };
      }
      const result = await tool.execute(toolCallId, params, signal, onUpdate);
      if (!result.isError) {
        const text = extractText(result);
        if (text) await options.cache.set(key, text, options.ttlSeconds);
      }
      return result;
    },
  };
}
