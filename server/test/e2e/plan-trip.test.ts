import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeTripRequest } from "../../src/contracts/index.ts";
import { salvage, mergeDay } from "../../src/application/partial-plan.ts";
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
    if (snapshot && ["completed", "partial", "failed", "cancelled"].includes(snapshot.status)) {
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

describe("部分交付与按日重试", () => {
  const request = normalizeTripRequest({
    city: "杭州", travel_days: 2, start_date: validPlan.start_date, end_date: validPlan.end_date,
    transportation: "公交", accommodation: "民宿", user_id: "test-user",
  });
  const oneDay = {
    ...validPlan, start_date: validPlan.end_date, days: [{ ...validPlan.days[1]!, day_index: 0 }],
  };
  async function draft() {
    const p = await salvage(request, [{ plan: { ...validPlan, days: [validPlan.days[0], { broken: true }] },
      issues: [] }], async () => []);
    return p!;
  }

  it("拒绝全部无效的日期；结构损坏的第二天不会覆盖第一天", async () => {
    expect(await salvage(request, [{ plan: {}, issues: [] }], async () => [])).toBeUndefined();
    const partial = await draft();
    expect(partial.recovery.failed).toMatchObject([{ day_index: 1 }]);
    expect(partial.days[0]?.attractions[0]?.name).toBe("西湖");
    expect(partial.days[1]?.attractions).toEqual([]);
  });

  it("部分交付落盘并重放，重复点击只生成一次，旧版本不再生成", async () => {
    const partial = await draft();
    let calls = 0;
    const agent = { async run(opts: AgentRunnerOptions) {
      calls++;
      if (calls === 1) return { partial, plan: null, text: "" };
      expect(opts.request).toMatchObject({ travel_days: 1, start_date: validPlan.end_date });
      expect(opts.memorySnippet).toContain("西湖");
      await new Promise(r => setTimeout(r, 15));
      return { plan: oneDay, text: "" };
    }, async dispose() {} };
    const { taskId, snapshot } = await runCase(agent, request);
    expect(snapshot.status).toBe("partial");
    const tasks = new JsonlTaskRepository(config);
    await tasks.reconcileOnStartup();
    expect((await tasks.get(taskId))?.status).toBe("partial");
    const retry = new PlanTripUseCase({ tasks, agent, publish() {},
      memory: new MemoryManager(new InMemoryStore(), config, clock, logger) });
    await expect(retry.retryDay(taskId, 1, 1, "other")).rejects.toMatchObject({ status: 404 });
    await expect(retry.retryDay(taskId, 0, 1, request.user_id)).rejects.toMatchObject({ status: 400 });
    const pending = retry.retryDay(taskId, 1, 1, request.user_id);
    await expect(retry.retryDay(taskId, 1, 1, request.user_id)).rejects.toMatchObject({ status: 409 });
    const result = await pending;
    expect(result.success).toBe(true);
    expect(result.data.days[0]).toEqual(partial.days[0]);
    expect(result.data.days[1]?.day_index).toBe(1);
    expect((await new JsonlTaskRepository(config).get(taskId))?.status).toBe("completed");
    await expect(retry.retryDay(taskId, 1, 1, request.user_id)).rejects.toMatchObject({ status: 409 });
    expect(calls).toBe(2);
  });

  it("再次失败时保留已验证内容，递增版本并允许重试", async () => {
    const partial = await draft();
    const { taskId } = await runCase({ run: async () => ({ plan: null, text: "", partial }), async dispose() {} }, request);
    const tasks = new JsonlTaskRepository(config);
    const retry = new PlanTripUseCase({ tasks, agent: new FakeAgent(null), publish() {},
      memory: new MemoryManager(new InMemoryStore(), config, clock, logger) });
    const result = await retry.retryDay(taskId, 1, 1, request.user_id);
    expect(result.success).toBe(false);
    expect(result.data).toMatchObject({ recovery: { version: 2 } });
    expect(result.data.days[0]).toEqual(partial.days[0]);
    await expect(retry.retryDay(taskId, 1, 1, request.user_id)).rejects.toMatchObject({ status: 409 });
  });

  it("拒绝累计超预算或缺少跨城衔接的合并", async () => {
    const partial = await draft();
    const expensive = structuredClone(oneDay);
    expensive.days[0]!.attractions[0]!.ticket_price = 101;
    expect(() => mergeDay({ ...request, budget_limit: 100 }, partial, expensive, 1)).toThrow(/超过上限/);
    partial.days[0]!.city = "上海";
    expect(() => mergeDay(request, partial, oneDay, 1)).toThrow(/交通衔接/);
  });
});
