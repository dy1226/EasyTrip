import { TripPlanSchema } from "../contracts/index.ts";
import type { CityStay, PlanPatch, TripPlan, TripRequest } from "../contracts/index.ts";

/**
 * 纯业务规则：不依赖 pi、高德、Fastify。
 * 既能被 `submit_trip_plan` 工具在运行时校验，也能被单元测试直接覆盖。
 */

const DAY_MS = 86_400_000;

export function parseDate(text: string): Date {
  const date = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) throw new Error(`非法日期: ${text}`);
  return date;
}

export function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** 从开始日期起枚举行程中的每一天。 */
export function enumerateDates(startDate: string, days: number): string[] {
  const start = parseDate(startDate);
  return Array.from({ length: days }, (_, i) => formatDate(new Date(start.getTime() + i * DAY_MS)));
}

/** 多城市行程：按停留天数把每一天分配到城市。 */
export function allocateCities(cities: CityStay[], totalDays: number): string[] {
  const allocation: string[] = [];
  for (const stay of cities) {
    for (let i = 0; i < stay.days; i += 1) allocation.push(stay.city);
  }
  while (allocation.length < totalDays) allocation.push(cities[cities.length - 1]?.city ?? "");
  return allocation.slice(0, totalDays);
}

/** 请求自身的跨字段一致性：天数、日期区间、城市停留总和。 */
export function validateTripRequest(request: TripRequest): string[] {
  const errors: string[] = [];
  const start = new Date(request.start_date + "T00:00:00Z");
  const end = new Date(request.end_date + "T00:00:00Z");
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) ||
      formatDate(start) !== request.start_date || formatDate(end) !== request.end_date) {
    return ["日期不是有效的日历日期"];
  }
  const spanDays = Math.round((end.getTime() - start.getTime()) / DAY_MS) + 1;

  if (end < start) errors.push("结束日期早于开始日期");
  if (spanDays !== request.travel_days) {
    errors.push(`日期区间共 ${spanDays} 天，与 travel_days=${request.travel_days} 不一致`);
  }
  const stayDays = request.cities.reduce((sum, stay) => sum + stay.days, 0);
  if (stayDays !== request.travel_days) {
    errors.push(`各城市停留天数之和 ${stayDays} 与 travel_days=${request.travel_days} 不一致`);
  }
  return errors;
}

export interface PlanIssue {
  code: string;
  message: string;
  day_index?: number;
  path?: string;
}

export function planIssues(plan: TripPlan, request?: TripRequest): PlanIssue[] {
  const issues: PlanIssue[] = [];
  function add(code: string, message: string, day_index?: number) {
    issues.push({ code, message, day_index });
  }
  plan.days.forEach((day, index) => {
    if (day.day_index !== index) add("DAY_INDEX", `第 ${index + 1} 天的 day_index 应为 ${index}，实际为 ${day.day_index}`, index);
    const timestamp = Date.parse(day.date + "T00:00:00Z");
    if (!Number.isFinite(timestamp) || formatDate(new Date(timestamp)) !== day.date) {
      add("INVALID_DATE", `第 ${index + 1} 天日期非法`, index);
    } else if (index > 0) {
      const prev = new Date(plan.days[index - 1]!.date + "T00:00:00Z");
      const current = new Date(timestamp);
      if (current.getTime() - prev.getTime() !== DAY_MS) {
        add("DATE_GAP", `第 ${index + 1} 天的日期 ${day.date} 与上一天 ${plan.days[index - 1]!.date} 不连续`, index);
      }
    }
    if (day.attractions.length === 0) add("NO_ATTRACTION", `第 ${index + 1} 天没有任何景点`, index);
    if (!day.meals.some((meal) => meal.type === "breakfast")) add("NO_BREAKFAST", `第 ${index + 1} 天缺少早餐`, index);
    if (!day.meals.some((meal) => meal.type === "lunch")) add("NO_LUNCH", `第 ${index + 1} 天缺少午餐`, index);
    if (!day.meals.some((meal) => meal.type === "dinner")) add("NO_DINNER", `第 ${index + 1} 天缺少晚餐`, index);
    for (const attraction of day.attractions) {
      const loc = attraction.location;
      if (loc && (Math.abs(loc.longitude) > 180 || Math.abs(loc.latitude) > 90)) {
        add("COORDINATES", `景点「${attraction.name}」坐标非法`, index);
      }
    }
  });

  if (plan.days.length > 0 && plan.days[0]!.date !== plan.start_date) {
    add("START_DATE", `首日 ${plan.days[0]!.date} 与 start_date ${plan.start_date} 不一致`);
  }
  const lastDay = plan.days[plan.days.length - 1];
  if (lastDay && lastDay.date !== plan.end_date) {
    add("END_DATE", `末日 ${lastDay.date} 与 end_date ${plan.end_date} 不一致`);
  }

  if (plan.budget) {
    const b = plan.budget;
    const sum = b.total_attractions + b.total_hotels + b.total_meals + b.total_transportation + b.total_inter_city_transport;
    if (Math.abs(sum - b.total) > 1) {
      add("BUDGET_SUM", `预算合计 ${b.total} 与分项之和 ${sum} 不一致`);
    }
  }

  if (request) {
    if (plan.days.length !== request.travel_days)
      add("DAY_COUNT", `请求 ${request.travel_days} 天，实际 ${plan.days.length} 天`);
    if (plan.start_date !== request.start_date || plan.end_date !== request.end_date)
      add("DATE_RANGE", `请求日期应为 ${request.start_date} 至 ${request.end_date}`);
    if (plan.city !== request.cities[0]?.city) add("PRIMARY_CITY", "首个城市与请求不符");
    if (plan.cities.length && (plan.cities.length !== request.cities.length ||
      plan.cities.some((city, i) => city !== request.cities[i]?.city))) {
      add("CITY_LIST", "途经城市列表与请求顺序不一致");
    }
    issues.push(...cityIssues(request, plan));
  }
  return issues;
}

function cityIssues(request: TripRequest, plan: TripPlan): PlanIssue[] {
  const expected = allocateCities(request.cities, request.travel_days);
  return plan.days.flatMap((day, i) => expected[i] && day.city !== expected[i]
    ? [{ code: "CITY", day_index: i, message: `第 ${i + 1} 天应在 ${expected[i]}，实际为 ${day.city}` }]
    : []);
}

export function validateItinerary(plan: TripPlan): string[] {
  return planIssues(plan).map(issue => issue.message);
}

export function validateCityAllocation(request: TripRequest, plan: TripPlan): string[] {
  return cityIssues(request, plan).map(issue => issue.message);
}

/** 生成、评测共享相同的结构和请求约束。 */
export function checkPlan(raw: unknown, request?: TripRequest): { plan: TripPlan | null; issues: PlanIssue[] } {
  const parsed = TripPlanSchema.safeParse(raw);
  if (!parsed.success) return { plan: null, issues: parsed.error.issues.map(i => ({
    code: "SCHEMA", path: i.path.join("."), message: `${i.path.join(".")}: ${i.message}`,
  })) };
  const issues = planIssues(parsed.data, request);
  return { plan: issues.length ? null : parsed.data, issues };
}

/**
 * 应用一个局部补丁，返回新计划（不改原对象）。
 *
 * 纯函数：对话式修改计划时，由 patch_trip_plan 工具调用，
 * 之后再交给 validateItinerary 做内容校验。
 */
export function applyPlanPatch(plan: TripPlan, patch: PlanPatch): TripPlan {
  const days = plan.days.map((day) => ({ ...day }));
  const target = days[patch.day_index];
  if (!target) throw new Error(`day_index 越界：${patch.day_index}（共 ${days.length} 天）`);

  switch (patch.op) {
    case "replace_day":
      days[patch.day_index] = { ...patch.day, day_index: patch.day_index, date: target.date };
      break;
    case "update_hotel":
      days[patch.day_index] = { ...target, hotel: patch.hotel };
      break;
    case "add_attraction":
      days[patch.day_index] = { ...target, attractions: [...target.attractions, patch.attraction] };
      break;
    case "remove_attraction": {
      const remaining = target.attractions.filter((item) => item.name !== patch.attraction_name);
      if (remaining.length === target.attractions.length) {
        throw new Error(`第 ${patch.day_index + 1} 天没有名为「${patch.attraction_name}」的景点`);
      }
      days[patch.day_index] = { ...target, attractions: remaining };
      break;
    }
    case "update_meals":
      days[patch.day_index] = { ...target, meals: patch.meals };
      break;
    case "update_day_meta":
      days[patch.day_index] = {
        ...target,
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.transportation !== undefined ? { transportation: patch.transportation } : {}),
        ...(patch.accommodation !== undefined ? { accommodation: patch.accommodation } : {}),
      };
      break;
  }

  return { ...plan, days };
}
