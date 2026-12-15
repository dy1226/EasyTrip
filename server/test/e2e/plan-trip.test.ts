import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlanTripUseCase } from "../../src/application/plan-trip.ts";
import { InMemoryStore, MemoryManager } from "../../src/application/memory-manager.ts";
import { JsonlTaskRepository } from "../../src/adapters/persistence/task-repository.ts";
import { loadConfig } from "../../src/config/index.ts";
import type { AgentRunner, AgentRunnerOptions, Clock, Logger, Tracer } from "../../src/ports/index.ts";
import type { TaskEvent, TripPlan } from "../../src/contracts/index.ts";
import { createTracer, type SpanRecord } from "../../src/adapters/observability/tracer.ts";

/**
 * E2E：用脚本化的假 AgentRunner 驱动完整任务，
 * 校验事件序列（running -> collecting -> validating -> completed）与最终结果。
 */

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const clock: Clock = { now: () => Date.now(), sleep: async () => {} };
const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "easytrip-e2e-")) });

const attraction = (name: string, longitude?: number, latitude?: number) => ({
  name,
  name_zh: name,
  address: "",
  visit_duration: 120,
  description: "",
  category: "",
  ticket_price: 0,
  reservation_required: false,
  reservation_tips: "",
  image_url: "",
  ...(longitude !== undefined && latitude !== undefined ? { location: { longitude, latitude } } : {}),
});

const meal = (type: "breakfast" | "lunch" | "dinner", name: string) => ({
  type,
  name,
  description: "",
  estimated_cost: 0,
});

const validPlan: TripPlan = {
  city: "杭州",
  cities: ["杭州"],
  start_date: "2026-03-01",
  end_date: "2026-03-02",
  overall_suggestions: "早起避开人流",
  weather_info: [],
  days: [
    {
      date: "2026-03-01",
      day_index: 0,
      city: "杭州",
      is_transfer_day: false,
      transfer_info: "",
      description: "",
      transportation: "地铁",
      accommodation: "西湖民宿",
      attractions: [attraction("西湖", 120.15, 30.25)],
      meals: [
        meal("breakfast", "片儿川"),
        meal("lunch", "楼外楼"),
        meal("dinner", "知味观"),
      ],
    },
    {
      date: "2026-03-02",
      day_index: 1,
      city: "杭州",
      is_transfer_day: false,
      transfer_info: "",
      description: "",
      transportation: "公交",
      accommodation: "西湖民宿",
      attractions: [attraction("灵隐寺")],
      meals: [
        meal("breakfast", "豆浆油条"),
        meal("lunch", "素斋"),
        meal("dinner", "夜市小吃"),
      ],
    },
  ],
};

class FakeAgent implements AgentRunner {
  constructor(
    private readonly plan: TripPlan | null,
    private readonly text = "",
    private readonly options: { delayMs?: number; usage?: { inputTokens: number; outputTokens: number } } = {},
  ) {}
  async run(options: AgentRunnerOptions) {
    options.onActivity?.({ id: "a1", tool: "attraction_agent", label: "搜集景点", phase: "start", at: 1 });
    if (this.options.usage) {
      // 延迟期间模拟模型响应，让取消信号有机会先到达。
      await new Promise((resolve) => setTimeout(resolve, this.options.delayMs ?? 0));
      options.onUsage?.(this.options.usage);
    }
    options.onActivity?.({ id: "a1", tool: "attraction_agent", label: "搜集景点", phase: "end", at: 2, duration_ms: 10 });
    return { plan: this.plan, text: this.text };
  }
  async dispose() {}
}

async function runCase(
  agent: AgentRunner,
  request: Record<string, unknown> = {},
  tokenBudget?: number,
  tracerFactory?: (taskId: string) => Tracer,
) {
  const tasks = new JsonlTaskRepository(config);
  const events: TaskEvent[] = [];
  const useCase = new PlanTripUseCase({
    tasks,
    agent,
    memory: new MemoryManager(new InMemoryStore(), config, clock, logger),
    publish: (event) => events.push(event),
    tokenBudget,
    tracerFactory,
  });
  const requestPayload = {
    city: "杭州",
    cities: [{ city: "杭州", days: 2 }],
    start_date: "2026-03-01",
    end_date: "2026-03-02",
    travel_days: 2,
    transportation: "高铁",
    accommodation: "民宿",
    preferences: ["美食"],
    ...request,
  };
  const { taskId } = await useCase.submit(requestPayload);
  // 等待后台执行完成（event loop 上轮询任务快照）。
  for (let i = 0; i < 100; i += 1) {
    const snapshot = await tasks.snapshot(taskId);
    if (snapshot && ["completed", "failed", "cancelled"].includes(snapshot.status)) {
      return { taskId, events, snapshot };
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("任务超时未结束");
}

describe("PlanTripUseCase（假 LLM E2E）", () => {
  it("成功路径：事件按阶段推进并以 completed 收尾", async () => {
    const { events, snapshot } = await runCase(new FakeAgent(validPlan));
    const stages = events.map((event) => event.stage);
    expect(stages).toContain("initializing");
    expect(stages).toContain("collecting");
    expect(stages).toContain("validating");
    expect(stages[stages.length - 1]).toBe("completed");
    expect(events.some((event) => event.activity?.tool === "attraction_agent")).toBe(true);
    expect(snapshot?.status).toBe("completed");
    expect((snapshot?.result as { data: TripPlan }).data.days).toHaveLength(2);
  });

  it("失败路径：模型未提交计划时任务标记为 failed 并保留可读错误", async () => {
    const { events, snapshot } = await runCase(new FakeAgent(null, "我认为应该去西湖"));
    expect(snapshot?.status).toBe("failed");
    expect(snapshot?.error).toMatch(/未能提交合法的行程计划/);
    expect(events[events.length - 1]!.status).toBe("failed");
  });

  it("追踪：任务、记忆召回、agent 运行形成父子 span 树", async () => {
    const spans: SpanRecord[] = [];
    const tracerFactory = (taskId: string) =>
      createTracer({ clock, sink: (record) => spans.push(record) });
    const { taskId } = await runCase(new FakeAgent(validPlan), { user_id: "u-trace" }, undefined, tracerFactory);

    const names = spans.map((span) => span.name);
    expect(names).toContain("task.execute");
    expect(names).toContain("memory.buildPromptSnippet");
    expect(names).toContain("agent.run");

    const task = spans.find((span) => span.name === "task.execute")!;
    expect(task.attrs.task_id).toBe(taskId);
    for (const child of spans.filter((span) => span.name !== "task.execute")) {
      expect(child.parent_id).toBe(task.span_id);
    }
    expect(task.attrs.token_total).toBe(0);
    expect(task).toMatchObject({ status: "ok" });
  });

  it("请求校验：城市天数与总天数不一致时立即拒绝", async () => {
    const tasks = new JsonlTaskRepository(config);
    const useCase = new PlanTripUseCase({
      tasks,
      agent: new FakeAgent(validPlan),
      memory: new MemoryManager(new InMemoryStore(), config, clock, logger),
      publish: () => {},
    });
    await expect(
      useCase.submit({
        cities: [{ city: "杭州", days: 1 }],
        start_date: "2026-03-01",
        end_date: "2026-03-03",
        travel_days: 3,
        transportation: "高铁",
        accommodation: "民宿",
      }),
    ).rejects.toThrow(/不一致/);
  });

  it("取消：执行中 cancel 后任务记为 cancelled 而不是 failed", async () => {
    const tasks = new JsonlTaskRepository(config);
    const events: TaskEvent[] = [];
    const useCase = new PlanTripUseCase({
      tasks,
      agent: new FakeAgent(validPlan, "", { delayMs: 50, usage: { inputTokens: 10, outputTokens: 10 } }),
      memory: new MemoryManager(new InMemoryStore(), config, clock, logger),
      publish: (event) => events.push(event),
    });
    const { taskId } = await useCase.submit({
      cities: [{ city: "杭州", days: 2 }],
      start_date: "2026-03-01",
      end_date: "2026-03-02",
      travel_days: 2,
      transportation: "高铁",
      accommodation: "民宿",
    });
    expect(useCase.cancel(taskId)).toBe(true);
    for (let i = 0; i < 100; i += 1) {
      const snapshot = await tasks.snapshot(taskId);
      if (snapshot && ["completed", "failed", "cancelled"].includes(snapshot.status)) {
        expect(snapshot.status).toBe("cancelled");
        expect(events.some((event) => event.status === "cancelled")).toBe(true);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("任务超时未结束");
  });

  it("token 预算：超出预算时任务中止并标记 failed", async () => {
    const { snapshot } = await runCase(
      new FakeAgent(validPlan, "", { usage: { inputTokens: 900, outputTokens: 900 } }),
      {},
      100,
    );
    expect(snapshot?.status).toBe("failed");
    expect(snapshot?.error).toMatch(/token 预算/);
    // 用量落盘到任务记录（成本核算）。
    expect(snapshot?.usage).toEqual({ inputTokens: 900, outputTokens: 900 });
  });

  it("token 用量：成功时累计写入事件与快照", async () => {
    const { events, snapshot } = await runCase(
      new FakeAgent(validPlan, "", { usage: { inputTokens: 120, outputTokens: 80 } }),
    );
    expect(snapshot?.status).toBe("completed");
    expect(snapshot?.usage).toEqual({ inputTokens: 120, outputTokens: 80 });
    expect(events.at(-1)!.usage).toEqual({ inputTokens: 120, outputTokens: 80 });
  });

  it("成功后写入用户偏好记忆", async () => {
    const store = new InMemoryStore();
    const tasks = new JsonlTaskRepository(config);
    const memory = new MemoryManager(store, config, clock, logger);
    const useCase = new PlanTripUseCase({
      tasks,
      agent: new FakeAgent(validPlan),
      memory,
      publish: () => {},
    });
    const { taskId } = await useCase.submit({
      cities: [{ city: "杭州", days: 2 }],
      start_date: "2026-03-01",
      end_date: "2026-03-02",
      travel_days: 2,
      transportation: "高铁",
      accommodation: "民宿",
      preferences: ["自然风光"],
      user_id: "user-e2e",
    });
    for (let i = 0; i < 100; i += 1) {
      const snapshot = await tasks.snapshot(taskId);
      if (snapshot?.status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // 记忆提取是异步的，最多等待 1 秒。
    for (let i = 0; i < 20; i += 1) {
      const items = await store.listAll("user-e2e");
      if (items.length > 0) {
        expect(items.map((item) => item.content).join()).toContain("自然风光");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("未写入记忆");
  });
});
