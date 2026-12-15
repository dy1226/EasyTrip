import { describe, expect, it } from "vitest";
import { allocateCities, enumerateDates, validateItinerary, validateTripRequest } from "../../src/domain/itinerary.ts";
import { normalizeTripRequest } from "../../src/contracts/index.ts";
import type { TripPlan } from "../../src/contracts/index.ts";

const baseRequest = {
  city: "北京",
  cities: [{ city: "北京", days: 2 }, { city: "上海", days: 1 }],
  start_date: "2026-01-01",
  end_date: "2026-01-03",
  travel_days: 3,
  transportation: "高铁",
  accommodation: "经济型酒店",
  preferences: ["美食"],
};

function attraction(name: string, longitude: number, latitude: number) {
  return {
    name,
    name_zh: name,
    address: "",
    location: { longitude, latitude },
    visit_duration: 120,
    description: "",
    category: "",
    ticket_price: 0,
    reservation_required: false,
    reservation_tips: "",
    image_url: "",
  };
}

function meal(type: "breakfast" | "lunch" | "dinner", name: string) {
  return { type, name, description: "", estimated_cost: 0 };
}

function day(date: string, index: number, city: string, overrides: Partial<TripPlan["days"][number]> = {}): TripPlan["days"][number] {
  return {
    date,
    day_index: index,
    city,
    is_transfer_day: false,
    transfer_info: "",
    description: "",
    transportation: "",
    accommodation: "",
    attractions: [attraction(`${city}景点`, 116.4, 39.9)],
    meals: [meal("breakfast", "早餐"), meal("lunch", "午餐"), meal("dinner", "晚餐")],
    ...overrides,
  };
}

function plan(overrides: Partial<TripPlan> = {}): TripPlan {
  return {
    city: "北京",
    cities: ["北京", "上海"],
    start_date: "2026-01-01",
    end_date: "2026-01-03",
    days: [day("2026-01-01", 0, "北京"), day("2026-01-02", 1, "北京"), day("2026-01-03", 2, "上海")],
    weather_info: [],
    overall_suggestions: "",
    ...overrides,
  } as TripPlan;
}

describe("enumerateDates", () => {
  it("从开始日期连续枚举", () => {
    expect(enumerateDates("2026-01-30", 3)).toEqual(["2026-01-30", "2026-01-31", "2026-02-01"]);
  });
});

describe("allocateCities", () => {
  it("按停留天数分配并把余数给最后一座城市", () => {
    expect(allocateCities([{ city: "A", days: 2 }, { city: "B", days: 1 }], 4)).toEqual(["A", "A", "B", "B"]);
  });
});

describe("validateTripRequest", () => {
  it("接受自洽的请求", () => {
    expect(validateTripRequest(normalizeTripRequest(baseRequest))).toEqual([]);
  });

  it("拒绝天数与日期不一致", () => {
    const errors = validateTripRequest(normalizeTripRequest({ ...baseRequest, travel_days: 5 }));
    expect(errors.join("")).toMatch(/不一致/);
  });

  it("拒绝城市天数之和与总天数不一致", () => {
    const errors = validateTripRequest(
      normalizeTripRequest({ ...baseRequest, cities: [{ city: "北京", days: 1 }, { city: "上海", days: 1 }] }),
    );
    expect(errors.join("")).toMatch(/停留天数/);
  });

  it("单城市旧请求自动转换", () => {
    const normalized = normalizeTripRequest({
      city: "杭州",
      start_date: "2026-02-01",
      end_date: "2026-02-02",
      travel_days: 2,
      transportation: "飞机",
      accommodation: "民宿",
      preferences: [],
    });
    expect(normalized.cities).toEqual([{ city: "杭州", days: 2 }]);
  });
});

describe("validateItinerary", () => {
  it("接受合法计划", () => {
    expect(validateItinerary(plan())).toEqual([]);
  });

  it("检测日期不连续", () => {
    const broken = plan();
    broken.days[1] = day("2026-01-04", 1, "北京");
    expect(validateItinerary(broken).join("")).toMatch(/不连续/);
  });

  it("检测 day_index 错位", () => {
    const broken = plan();
    broken.days[2] = { ...broken.days[2]!, day_index: 5 };
    expect(validateItinerary(broken).join("")).toMatch(/day_index/);
  });

  it("检测缺少餐食", () => {
    const broken = plan();
    broken.days[0] = { ...broken.days[0]!, meals: [meal("lunch", "午餐")] };
    const errors = validateItinerary(broken).join("");
    expect(errors).toMatch(/早餐/);
    expect(errors).toMatch(/晚餐/);
  });

  it("检测预算分项与合计不一致", () => {
    const broken = plan({
      budget: {
        total_attractions: 100,
        total_hotels: 100,
        total_meals: 100,
        total_transportation: 100,
        total_inter_city_transport: 100,
        total: 999,
      },
    });
    expect(validateItinerary(broken).join("")).toMatch(/预算/);
  });

  it("检测首末日与请求日期不一致", () => {
    const broken = plan({ start_date: "2025-12-31" });
    expect(validateItinerary(broken).join("")).toMatch(/start_date/);
  });

  it("检测非法坐标", () => {
    const broken = plan();
    broken.days[0] = day("2026-01-01", 0, "北京", {
      attractions: [attraction("假景点", 999, 0)],
    });
    expect(validateItinerary(broken).join("")).toMatch(/坐标/);
  });
});
