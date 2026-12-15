import { describe, expect, it } from "vitest";
import { withCache } from "../../src/adapters/pi/tools/cached.ts";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { CacheStore, Logger } from "../../src/ports/index.ts";

/**
 * 缓存包装器：命中直接返回、未命中写回，
 * 并且在任务已取消时不再继续执行（即使是缓存命中）。
 */

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

function memoryCache(): CacheStore {
  const data = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      return (data.get(key) as T | undefined) ?? null;
    },
    async set(key: string, value: unknown) {
      data.set(key, value);
    },
  } as CacheStore;
}

function countingTool() {
  let calls = 0;
  const tool: AgentTool<{ city: string }, unknown> = {
    name: "attraction_agent",
    label: "景点",
    description: "test",
    parameters: { type: "object", properties: { city: { type: "string" } } } as never,
    execute: async () => {
      calls += 1;
      return { content: [{ type: "text", text: "西湖" }], details: {} };
    },
  };
  return { tool, calls: () => calls };
}

const aborted = () => {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
};

describe("withCache", () => {
  it("同一参数第二次命中缓存，不重复执行", async () => {
    const { tool, calls } = countingTool();
    const wrapped = withCache(tool, { cache: memoryCache(), ttlSeconds: 60, logger });
    const first = await wrapped.execute("1", { city: "杭州" }, undefined, undefined);
    const second = await wrapped.execute("2", { city: "杭州" }, undefined, undefined);
    expect(calls()).toBe(1);
    expect((second.details as { cached?: boolean }).cached).toBe(true);
    expect(JSON.stringify(second.content)).toContain("西湖");
    expect(first.isError).toBeFalsy();
  });

  it("取消后不再执行工具", async () => {
    const { tool, calls } = countingTool();
    const wrapped = withCache(tool, { cache: memoryCache(), ttlSeconds: 60, logger });
    const result = await wrapped.execute("1", { city: "杭州" }, aborted(), undefined);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("已取消");
    expect(calls()).toBe(0);
  });

  it("取消后即使缓存命中也不返回缓存", async () => {
    const { tool } = countingTool();
    const wrapped = withCache(tool, { cache: memoryCache(), ttlSeconds: 60, logger });
    await wrapped.execute("1", { city: "杭州" }, undefined, undefined);
    const result = await wrapped.execute("2", { city: "杭州" }, aborted(), undefined);
    expect(result.isError).toBe(true);
  });
});
