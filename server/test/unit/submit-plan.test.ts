import { describe, expect, it, vi } from "vitest";

// 本地 Node 20 缺少 node:fs 的 globSync（pi SDK 依赖 Node 22），
// 这里只需要 defineTool 的直通语义，因此 mock 掉 SDK 入口。
vi.mock("@earendil-works/pi-coding-agent", () => ({
  defineTool: (definition: unknown) => definition,
}));

import { createSubmitPlanTool, type SubmitPlanController } from "../../src/adapters/pi/tools/submit-plan.ts";
import { normalizeTripRequest, type TripPlan } from "../../src/contracts/index.ts";

/**
 * submit_trip_plan 工具：结构与内容两道校验，
 * 失败时把错误文本作为工具结果回传给模型重试。
 */

const request = normalizeTripRequest({
  city: "杭州",
  cities: [{ city: "杭州", days: 2 }],
  start_date: "2026-03-01",
  end_date: "2026-03-02",
  travel_days: 2,
  transportation: "高铁",
  accommodation: "民宿",
});

const plan = (city: string): TripPlan =>
  ({
    city: "杭州",
    cities: ["杭州"],
    start_date: "2026-03-01",
    end_date: "2026-03-02",
    days: [
      {
        date: "2026-03-01",
        day_index: 0,
        city,
        attractions: [{ name: "西湖" }],
        meals: [
          { type: "breakfast", name: "片儿川" },
          { type: "lunch", name: "楼外楼" },
          { type: "dinner", name: "知味观" },
        ],
      },
      {
        date: "2026-03-02",
        day_index: 1,
        city,
        attractions: [{ name: "灵隐寺" }],
        meals: [
          { type: "breakfast", name: "豆浆" },
          { type: "lunch", name: "素斋" },
          { type: "dinner", name: "夜市" },
        ],
      },
    ],
  }) as unknown as TripPlan;

async function execute(controller: SubmitPlanController, params: unknown) {
  const tool = createSubmitPlanTool(controller, request);
  return tool.execute("call-1", params as never, undefined, undefined, {} as never);
}

describe("submit_trip_plan", () => {
  it("合法计划被接收并终止对话", async () => {
    const controller: SubmitPlanController = { submitted: null, attempts: 0 };
    const result = await execute(controller, plan("杭州"));
    expect(result.isError).toBeFalsy();
    expect(controller.submitted).not.toBeNull();
    expect((result as { terminate?: boolean }).terminate).toBe(true);
  });

  it("结构不合法时回传错误文本", async () => {
    const controller: SubmitPlanController = { submitted: null, attempts: 0 };
    const result = await execute(controller, { city: "杭州" });
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0]!.text).toMatch(/计划字段不合法/);
    expect(controller.attempts).toBe(1);
  });

  it("城市分配错误时被拒绝（validateCityAllocation 已接线）", async () => {
    const controller: SubmitPlanController = { submitted: null, attempts: 0 };
    // 两天都应在杭州，这里第二天写成上海。
    const bad = plan("杭州");
    bad.days[1]!.city = "上海";
    const result = await execute(controller, bad);
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0]!.text).toMatch(/城市分配不合法/);
    expect(controller.submitted).toBeNull();
  });
});
