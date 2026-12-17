import { describe, expect, it, vi } from "vitest";

// 本地 Node 20 缺少 node:fs 的 globSync（pi SDK 依赖 Node 22），
// 这里只需要 defineTool 的直通语义，因此 mock 掉 SDK 入口。
vi.mock("@earendil-works/pi-coding-agent", () => ({
  defineTool: (definition: unknown) => definition,
}));

import { createPatchPlanTool, type PatchPlanController } from "../../src/adapters/pi/tools/patch-plan.ts";
import { normalizeTripRequest, type TripPlan } from "../../src/contracts/index.ts";

/**
 * patch_trip_plan 工具：结构校验 -> 应用 -> 内容校验，
 * 失败时把错误文本回传给模型重试，成功时更新 controller。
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

const attraction = (name: string) => ({
  name,
  name_zh: "",
  address: "",
  visit_duration: 60,
  description: "",
  category: "",
  ticket_price: 0,
  reservation_required: false,
  reservation_tips: "",
  image_url: "",
});

const plan = (): TripPlan =>
  ({
    city: "杭州",
    cities: ["杭州"],
    start_date: "2026-03-01",
    end_date: "2026-03-02",
    days: [0, 1].map((index) => ({
      date: `2026-03-0${index + 1}`,
      day_index: index,
      city: "杭州",
      is_transfer_day: false,
      transfer_info: "",
      description: "",
      transportation: "",
      accommodation: "",
      attractions: [attraction(index === 0 ? "西湖" : "灵隐寺")],
      meals: [
        { type: "breakfast", name: "早餐", description: "", estimated_cost: 0 },
        { type: "lunch", name: "午餐", description: "", estimated_cost: 0 },
        { type: "dinner", name: "晚餐", description: "", estimated_cost: 0 },
      ],
    })),
  }) as unknown as TripPlan;

async function execute(controller: PatchPlanController, params: unknown) {
  const tool = createPatchPlanTool(controller, request);
  return tool.execute("call-1", params as never, undefined, undefined, {} as never);
}

describe("patch_trip_plan", () => {
  it("拒绝跨城市替换且保留原计划", async () => {
    const original = plan();
    const controller = { plan: original, applied: 0, attempts: 0 };
    const result = await execute(controller, {
      op: "replace_day", day_index: 1, day: { ...original.days[1], city: "上海" },
    });
    expect(result.isError).toBe(true);
    expect(controller.plan).toBe(original);
    expect(controller.plan.days[1]?.city).toBe("杭州");
  });
  it("合法补丁被应用并更新 controller", async () => {
    const controller: PatchPlanController = { plan: plan(), applied: 0, attempts: 0 };
    const result = await execute(controller, { op: "add_attraction", day_index: 1, attraction: attraction("博物馆") });
    expect(result.isError).toBeFalsy();
    expect(controller.applied).toBe(1);
    expect(controller.plan.days[1]!.attractions.map((a) => a.name)).toContain("博物馆");
  });

  it("结构不合法时回传错误文本", async () => {
    const controller: PatchPlanController = { plan: plan(), applied: 0, attempts: 0 };
    const result = await execute(controller, { op: "nope", day_index: 0 });
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0]!.text).toMatch(/补丁字段不合法/);
    expect(controller.applied).toBe(0);
  });

  it("修改后缺少景点会被拒绝", async () => {
    const controller: PatchPlanController = { plan: plan(), applied: 0, attempts: 0 };
    const result = await execute(controller, { op: "remove_attraction", day_index: 0, attraction_name: "西湖" });
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0]!.text).toMatch(/没有任何景点/);
  });

  it("删除不存在的景点被拒绝", async () => {
    const controller: PatchPlanController = { plan: plan(), applied: 0, attempts: 0 };
    const result = await execute(controller, { op: "remove_attraction", day_index: 0, attraction_name: "不存在" });
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0]!.text).toMatch(/补丁无法应用/);
  });
});
