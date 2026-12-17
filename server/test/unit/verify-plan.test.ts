import { describe, expect, it, vi } from "vitest";
import { createVerifier, recalculateBudget } from "../../src/application/verify-plan.ts";
import { normalizeTripRequest, TripPlanSchema } from "../../src/contracts/index.ts";
import type { MapProvider, Poi } from "../../src/ports/index.ts";
import { createSubmitPlanTool, type SubmitPlanController } from "../../src/adapters/pi/tools/submit-plan.ts";
import { createPatchPlanTool } from "../../src/adapters/pi/tools/patch-plan.ts";

vi.mock("@earendil-works/pi-coding-agent", () => ({ defineTool: (definition: unknown) => definition }));

const request = normalizeTripRequest({
  city: "苏州", start_date: "2026-10-01", end_date: "2026-10-02", travel_days: 2,
  transportation: "公交", accommodation: "酒店", daily_minutes: 300,
});
function poi(name: string): Poi {
  return { id: "ID-" + name, name, address: "查询地址", city: "苏州市", district: "姑苏区",
    location: { latitude: 31.32, longitude: name === "留园" ? 120.58 : 120.62 } };
}
function maps(): MapProvider {
  return {
    name: "fake", getWeather: async () => "", geocode: async () => null, searchPoi: async () => "",
    findPois: vi.fn(async (name: string) => [poi(name)]), routeMinutes: vi.fn(async () => 50),
  };
}
function plan() {
  return TripPlanSchema.parse({
    city: "苏州", cities: ["苏州"], start_date: request.start_date, end_date: request.end_date,
    days: [request.start_date, request.end_date].map((date, day_index) => ({
      date, day_index, city: "苏州", hotel: { name: "客栈", estimated_cost: 200 },
      meals: ["breakfast", "lunch", "dinner"].map(type => ({ type, name: type, estimated_cost: 20 })),
      attractions: (day_index ? ["拙政园", "留园"] : ["虎丘"]).map(name => ({
        name, visit_duration: 120, ticket_price: 60,
      })),
    })), budget: { total_transportation: 30, total: 30 },
  });
}
describe("行程核验", () => {
  it("核实景点并按出行顺序计算路程，修复重复使用已有证据", async () => {
    const map = maps(), verify = createVerifier(map, request), p = plan();
    expect(await verify(p)).toEqual([]);
    expect(p.days[1]?.verification).toMatchObject({ known_minutes: 290, routes: [{ mode: "transit", minutes: 50 }] });
    expect(p.days[1]?.attractions[0]).toMatchObject({ poi_id: "ID-拙政园", address: "查询地址" });
    await verify(p);
    expect(map.findPois).toHaveBeenCalledTimes(3);
    expect(map.routeMinutes).toHaveBeenCalledTimes(1);
  });

  it("复用研究会话已核对的名称与 ID，缺失的候选单独查询", async () => {
    const map = maps(), p = plan();
    p.days[0]!.attractions[0]!.poi_id = "ID-虎丘";
    const verify = createVerifier(map, request, undefined, [{ city: "苏州", candidates: [poi("虎丘")] }]);
    expect(await verify(p)).toEqual([]);
    expect(map.findPois).toHaveBeenCalledTimes(2);
    expect(map.findPois).not.toHaveBeenCalledWith("虎丘", "苏州");
    expect(p.days[0]?.verification?.pois[0]?.status).toBe("verified");
  });

  it("同名景点保留歧义，有高德 ID 时才选择匹配记录", async () => {
    const map = maps(), p = plan();
    map.findPois = async name => [poi(name), { ...poi(name), id: "second" }];
    p.days[1]!.attractions[1]!.poi_id = "second";
    expect(await createVerifier(map, request)(p)).toEqual([]);
    expect(p.days[1]?.verification?.pois).toMatchObject([{ status: "unknown" }, { status: "verified", id: "second" }]);
    expect(map.routeMinutes).not.toHaveBeenCalled();
  });

  it("非本地 POI ID 明确冲突，无法找到的景点不伪造坐标", async () => {
    const map = maps(), p = plan();
    map.findPois = async name => [{ ...poi(name), city: "上海市", district: "黄浦区" }];
    p.days[0]!.attractions[0]!.poi_id = "ID-虎丘";
    p.days[1]!.attractions[0]!.location = { longitude: 1, latitude: 1 };
    expect(await createVerifier(map, request)(p)).toMatchObject([{ code: "POI_CITY", day_index: 0 }]);
    expect(p.days[1]?.attractions[0]?.location).toBeUndefined();
  });

  it("路程超时只降级相应路段，游玩下限超标仍拒绝", async () => {
    const map = maps(), p = plan();
    map.routeMinutes = async () => { throw new Error("timeout"); };
    const verify = createVerifier(map, request);
    expect(await verify(p)).toEqual([]);
    expect(p.days[1]?.verification?.pois.every(v => v.status === "verified")).toBe(true);
    expect(p.days[1]?.verification?.routes[0]?.minutes).toBeNull();
    p.days[1]!.attractions[0]!.visit_duration = 200;
    expect(await verify(p)).toMatchObject([{ code: "TIME_LIMIT" }]);
  });

  it("按两天一夜计算门票、住宿、餐费和交通，超过上限时拒绝", () => {
    const p = plan();
    expect(recalculateBudget(p, 529)).toMatchObject([{ code: "BUDGET_LIMIT" }]);
    expect(p.budget).toMatchObject({ total: 530, total_hotels: 200, total_meals: 120, total_attractions: 180 });
    expect(recalculateBudget(p, 530)).toEqual([]);
  });

  it("错城反馈允许只重交错误日期", async () => {
    const ctrl: SubmitPlanController = { attempts: 0, submitted: null };
    const tool = createSubmitPlanTool(ctrl, request, createVerifier(maps(), request));
    const p = plan();
    p.days[1]!.city = "无锡";
    await tool.execute("first", p as never, undefined, undefined, {} as never);
    expect(ctrl.repairDay).toBe(1);
    await tool.execute("retry", { ...p, days: [plan().days[1]] } as never, undefined, undefined, {} as never);
    expect(ctrl.submitted?.days.map(d => d.city)).toEqual(["苏州", "苏州"]);
  });

  it("中文全名优先于简称，防止同名误匹配", async () => {
    const map = maps(), p = plan();
    p.days[0]!.attractions[0]!.name_zh = "古迹";
    await createVerifier(map, request)(p);
    expect(p.days[0]?.verification?.pois[0]?.name).toBe("虎丘");
  });

  it("单日修复时保留其他日期，重新校验原始约束", async () => {
    const ctrl: SubmitPlanController = { attempts: 0, submitted: null };
    const tool = createSubmitPlanTool(ctrl, request, createVerifier(maps(), request));
    const p = plan();
    p.days[1]!.attractions[0]!.visit_duration = 200;
    const result = await tool.execute("first", p as never, undefined, undefined, {} as never);
    expect(result.isError).toBe(true);
    expect(ctrl.repairDay).toBe(1);
    const fixed = plan();
    await tool.execute("retry", { ...fixed, days: fixed.days.slice(1) } as never, undefined, undefined, {} as never);
    expect(ctrl.submitted?.days).toHaveLength(2);
    expect(ctrl.submitted?.days[0]?.attractions[0]?.name).toBe("虎丘");
    expect(ctrl.acceptedId).toBe("retry");
  });

  it("初次提交加两轮失败后终止，不接受额外提交", async () => {
    const ctrl: SubmitPlanController = { attempts: 0, submitted: null };
    const tool = createSubmitPlanTool(ctrl, request, createVerifier(maps(), request));
    for (let i = 0; i < 3; i++) {
      const result = await tool.execute(String(i), {} as never, undefined, undefined, {} as never);
      expect(result.terminate).toBe(i === 2);
    }
    await tool.execute("extra", plan() as never, undefined, undefined, {} as never);
    expect(ctrl.submitted).toBeNull();
    expect(ctrl.attempts).toBe(3);
  });

  it("聊天改酒店触发预算校验，失败不污染原计划", async () => {
    const original = plan(), ctrl = { attempts: 0, applied: 0, plan: original };
    const limited = { ...request, budget_limit: 600 };
    const tool = createPatchPlanTool(ctrl, limited, createVerifier(maps(), limited));
    const result = await tool.execute("chat", { op: "update_hotel", day_index: 0,
      hotel: { name: "酒店", estimated_cost: 500 } } as never, undefined, undefined, {} as never);
    expect(result.isError).toBe(true);
    expect(ctrl.plan.days[0]?.hotel?.estimated_cost).toBe(200);
    expect(ctrl.plan.budget?.total).toBe(30);
  });
});
