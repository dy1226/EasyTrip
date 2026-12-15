import { describe, expect, it } from "vitest";
import { applyPlanPatch, validateItinerary } from "../../src/domain/itinerary.ts";
import { PlanPatchSchema, type TripPlan } from "../../src/contracts/index.ts";

/**
 * 局部修改计划：补丁必须是"最小改动"，且应用后仍通过 validateItinerary。
 */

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

const day = (date: string, day_index: number, attractions: string[], meals: string[]): TripPlan["days"][number] => ({
  date,
  day_index,
  city: "杭州",
  is_transfer_day: false,
  transfer_info: "",
  description: "",
  transportation: "",
  accommodation: "",
  attractions: attractions.map(attraction),
  meals: [
    { type: "breakfast", name: meals[0]!, description: "", estimated_cost: 0 },
    { type: "lunch", name: meals[1]!, description: "", estimated_cost: 0 },
    { type: "dinner", name: meals[2]!, description: "", estimated_cost: 0 },
  ],
});

const basePlan: TripPlan = {
  city: "杭州",
  cities: ["杭州"],
  start_date: "2026-03-01",
  end_date: "2026-03-02",
  weather_info: [],
  overall_suggestions: "",
  days: [day("2026-03-01", 0, ["西湖"], ["片儿川", "楼外楼", "知味观"]), day("2026-03-02", 1, ["灵隐寺"], ["豆浆", "素斋", "夜市"])],
};

describe("PlanPatchSchema", () => {
  it("接受合法的补丁", () => {
    expect(PlanPatchSchema.safeParse({ op: "add_attraction", day_index: 0, attraction: attraction("博物馆") }).success).toBe(true);
  });

  it("拒绝负数的 day_index 与未知 op", () => {
    expect(PlanPatchSchema.safeParse({ op: "add_attraction", day_index: -1, attraction: attraction("x") }).success).toBe(false);
    expect(PlanPatchSchema.safeParse({ op: "rewrite_everything" }).success).toBe(false);
  });
});

describe("applyPlanPatch", () => {
  it("add_attraction 只改目标日，其他日不变", () => {
    const next = applyPlanPatch(basePlan, { op: "add_attraction", day_index: 1, attraction: attraction("博物馆") });
    expect(next.days[1]!.attractions.map((a) => a.name)).toContain("博物馆");
    expect(next.days[0]).toEqual(basePlan.days[0]);
    // 不可变：原计划不受影响。
    expect(basePlan.days[1]!.attractions).toHaveLength(1);
  });

  it("remove_attraction 删除指定景点", () => {
    const next = applyPlanPatch(basePlan, { op: "remove_attraction", day_index: 0, attraction_name: "西湖" });
    expect(next.days[0]!.attractions).toHaveLength(0);
  });

  it("remove_attraction 找不到景点时报错", () => {
    expect(() => applyPlanPatch(basePlan, { op: "remove_attraction", day_index: 0, attraction_name: "不存在" })).toThrow(/没有名为/);
  });

  it("update_hotel 与 update_day_meta 更新字段", () => {
    const withHotel = applyPlanPatch(basePlan, {
      op: "update_hotel",
      day_index: 0,
      hotel: { name: "西湖民宿", address: "", price_range: "", rating: "", type: "", estimated_cost: 300 },
    });
    expect(withHotel.days[0]!.hotel?.name).toBe("西湖民宿");

    const withMeta = applyPlanPatch(basePlan, { op: "update_day_meta", day_index: 1, transportation: "公交" });
    expect(withMeta.days[1]!.transportation).toBe("公交");
    expect(withMeta.days[1]!.city).toBe("杭州");
  });

  it("replace_day 保留原日期与 day_index", () => {
    const next = applyPlanPatch(basePlan, {
      op: "replace_day",
      day_index: 0,
      day: { ...basePlan.days[0]!, date: "2099-01-01", day_index: 9, attractions: [attraction("新景点")] },
    });
    expect(next.days[0]!.date).toBe("2026-03-01");
    expect(next.days[0]!.day_index).toBe(0);
    expect(next.days[0]!.attractions[0]!.name).toBe("新景点");
  });

  it("越界的 day_index 报错", () => {
    expect(() => applyPlanPatch(basePlan, { op: "update_meals", day_index: 5, meals: [] })).toThrow(/越界/);
  });

  it("补丁后缺少三餐会被 validateItinerary 拒绝", () => {
    const next = applyPlanPatch(basePlan, { op: "update_meals", day_index: 0, meals: [] });
    expect(validateItinerary(next).join()).toMatch(/缺少早餐/);
  });
});
