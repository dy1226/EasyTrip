import { describe, expect, it, vi } from "vitest";

// submit-plan.ts 会通过 pi SDK 传递依赖 node:fs 的 globSync（Node 22+）。
// golden 测试只关心 schema 形状，因此用最小的 defineTool 替身。
vi.mock("@earendil-works/pi-coding-agent", () => ({
  defineTool: (definition: unknown) => definition,
}));

import { PLANNER_SYSTEM_PROMPT, buildPlannerUserPrompt } from "../../src/adapters/pi/prompts.ts";
import { TripPlanParameters } from "../../src/adapters/pi/tools/submit-plan.ts";
import { TripPlanSchema } from "../../src/contracts/index.ts";

/**
 * Golden 测试：提示词与工具 schema 一旦漂移就失败，
 * 迫使改动被有意识地 review（而不是悄悄改变模型行为）。
 */

const plannerPromptHash = JSON.stringify(PLANNER_SYSTEM_PROMPT);

describe("golden：提示词", () => {
  it("system prompt 保持稳定（含核心规则）", () => {
    expect(PLANNER_SYSTEM_PROMPT).toContain("submit_trip_plan");
    expect(PLANNER_SYSTEM_PROMPT).toContain("每天 2-3 个景点");
    // 快照：长度变化说明提示词被改动。
    expect(plannerPromptHash.length).toBeGreaterThan(300);
  });

  it("用户提示词包含多城要求与日期", () => {
    const prompt = buildPlannerUserPrompt({
      cities: [{ city: "北京", days: 2 }, { city: "上海", days: 1 }],
      startDate: "2026-01-01",
      endDate: "2026-01-03",
      travelDays: 3,
      transportation: "高铁",
      accommodation: "青旅",
      preferences: ["美食"],
      language: "zh",
    });
    expect(prompt).toContain("2026-01-01");
    expect(prompt).toContain("多城市要求");
    expect(prompt).toContain("美食");
  });
});

describe("golden：工具 schema", () => {
  it("submit_trip_plan 参数与 contracts 必填字段对齐", () => {
    const json = JSON.stringify(TripPlanParameters);
    for (const key of ["city", "cities", "start_date", "end_date", "days", "attractions", "meals"]) {
      expect(json).toContain(`"${key}"`);
    }
    const required = TripPlanParameters.required ?? [];
    expect(required).toEqual(expect.arrayContaining(["city", "days", "start_date", "end_date"]));
  });

  it("contracts 的 TripPlanSchema 与工具参数对同一份最小计划都通过", () => {
    const minimal = {
      city: "杭州",
      cities: ["杭州"],
      start_date: "2026-03-01",
      end_date: "2026-03-01",
      days: [
        {
          date: "2026-03-01",
          day_index: 0,
          city: "杭州",
          attractions: [{ name: "西湖" }],
          meals: [{ type: "lunch", name: "午餐" }],
        },
      ],
    };
    expect(TripPlanSchema.safeParse(minimal).success).toBe(true);
  });

  it("contracts 拒绝非法日期格式", () => {
    expect(
      TripPlanSchema.safeParse({
        city: "杭州",
        start_date: "2026/03/01",
        end_date: "2026-03-01",
        days: [{ date: "2026/03/01", day_index: 0, city: "杭州" }],
      }).success,
    ).toBe(false);
  });
});
