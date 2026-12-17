import { describe, expect, it, vi } from "vitest";
import { TripSupervisor, type Researcher } from "../../src/application/supervisor.ts";
import type { AgentRunner, AgentRunnerOptions, Poi } from "../../src/ports/index.ts";

const request = {
  cities: ["苏州","无锡","南京"].map(city => ({ city, days: 1 })),
  travel_days: 3, start_date: "2026-10-01", end_date: "2026-10-03",
  transportation: "高铁", accommodation: "民宿", preferences: ["美食"],
};
const limits = { mode: "multi" as const, concurrency: 2, timeoutMs: 1000, tokenBudget: 10000 };
const turn = { tools: [], input_tokens: 10, output_tokens: 5, cache_read_tokens: 2, duration_ms: 20, submissions: [] };
const poi = (city: string): Poi => ({
  id: city, name: city + "公园", city, district: "", address: "", location: { latitude: 30, longitude: 120 },
});
function setup(research: Researcher, options = limits) {
  const run = vi.fn(async (opts: AgentRunnerOptions) => {
    opts.onUsage?.({ inputTokens: 100, outputTokens: 50 });
    return { plan: null, text: "test" };
  });
  const planner: AgentRunner = { run, async dispose() {} };
  return { run, supervisor: new TripSupervisor(planner, research, options) };
}

describe("城市研究调度", () => {
  it("有界并行、按原城市顺序聚合、隔离研究上下文并累计用量", async () => {
    let active = 0, peak = 0;
    const { supervisor, run } = setup(async input => {
      expect(input.preferences).toEqual(["美食"]);
      input.preferences.push(input.city);
      peak = Math.max(peak, ++active);
      await new Promise(r => setTimeout(r, input.city === "苏州" ? 20 : 2));
      active--;
      input.onTurn(turn);
      return [poi(input.city)];
    });
    const result = await supervisor.run({ request, taskId: "t" });
    expect(peak).toBe(2);
    expect(run.mock.calls[0]![0].research?.map(r => r.candidates[0]?.city)).toEqual(["苏州","无锡","南京"]);
    expect(result.usage).toEqual({ inputTokens: 136, outputTokens: 65 });
    expect(request.preferences).toEqual(["美食"]);
  });

  it("单城超时和空候选不会丢失其他城市", async () => {
    const { supervisor, run } = setup(async ({ city }) => {
      if (city === "苏州") return new Promise(() => {});
      return city === "无锡" ? [] : [poi(city)];
    }, { ...limits, timeoutMs: 25 });
    await supervisor.run({ request, taskId: "t" });
    expect(run.mock.calls[0]![0].research?.map(r => r.status)).toEqual(["timeout","insufficient","ready"]);
  });

  it("单城超出研究配额时保留规划阶段", async () => {
    const { supervisor, run } = setup(async ({ city, onTurn }) => {
      if (city === "苏州") onTurn({ ...turn, input_tokens: 2000 });
      return [poi(city)];
    });
    await supervisor.run({ request, taskId: "t" });
    expect(run.mock.calls[0]![0].research?.[0]?.status).toBe("budget");
  });

  it("全局预算耗尽后不再启动规划会话", async () => {
    const { supervisor, run } = setup(async ({ onTurn }) => {
      onTurn({ ...turn, input_tokens: 10001 });
      return [];
    });
    await expect(supervisor.run({ request, taskId: "t" })).rejects.toThrow("预算");
    expect(run).not.toHaveBeenCalled();
  });

  it("取消立即中止等待，不触发后续规划", async () => {
    const controller = new AbortController();
    const { supervisor, run } = setup(async () => new Promise(() => {}));
    const pending = supervisor.run({ request, taskId: "t", signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
});
