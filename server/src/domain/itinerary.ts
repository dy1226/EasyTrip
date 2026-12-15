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
  const start = parseDate(request.start_date);
  const end = parseDate(request.end_date);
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

/**
 * 计划校验：这是旧版 `_parse_response` 之后缺失的一层（旧版只保证 JSON 能解析成对象，
 * 不保证内容自洽）。返回错误文案列表，供 `submit_trip_plan` 原样回传给模型重试。
 */
export function validateItinerary(plan: TripPlan): string[] {
  const errors: string[] = [];

  plan.days.forEach((day, index) => {
    if (day.day_index !== index) errors.push(`第 ${index + 1} 天的 day_index 应为 ${index}，实际为 ${day.day_index}`);
    if (index > 0) {
      const prev = parseDate(plan.days[index - 1]!.date);
      const current = parseDate(day.date);
      if (current.getTime() - prev.getTime() !== DAY_MS) {
        errors.push(`第 ${index + 1} 天的日期 ${day.date} 与上一天 ${plan.days[index - 1]!.date} 不连续`);
      }
    }
    if (day.attractions.length === 0) errors.push(`第 ${index + 1} 天没有任何景点`);
    if (!day.meals.some((meal) => meal.type === "breakfast")) errors.push(`第 ${index + 1} 天缺少早餐`);
    if (!day.meals.some((meal) => meal.type === "lunch")) errors.push(`第 ${index + 1} 天缺少午餐`);
    if (!day.meals.some((meal) => meal.type === "dinner")) errors.push(`第 ${index + 1} 天缺少晚餐`);
    for (const attraction of day.attractions) {
      const loc = attraction.location;
      if (loc && (Math.abs(loc.longitude) > 180 || Math.abs(loc.latitude) > 90)) {
        errors.push(`景点「${attraction.name}」坐标非法`);
      }
    }
  });

  if (plan.days.length > 0 && plan.days[0]!.date !== plan.start_date) {
    errors.push(`首日 ${plan.days[0]!.date} 与 start_date ${plan.start_date} 不一致`);
  }
  const lastDay = plan.days[plan.days.length - 1];
  if (lastDay && lastDay.date !== plan.end_date) {
    errors.push(`末日 ${lastDay.date} 与 end_date ${plan.end_date} 不一致`);
  }

  if (plan.budget) {
    const b = plan.budget;
    const sum = b.total_attractions + b.total_hotels + b.total_meals + b.total_transportation + b.total_inter_city_transport;
    if (Math.abs(sum - b.total) > 1) {
      errors.push(`预算合计 ${b.total} 与分项之和 ${sum} 不一致`);
    }
  }

  return errors;
}

/** 逐日停留分配是否正确（多城市时每天的城市要在分配序列里）。 */
export function validateCityAllocation(request: TripRequest, plan: TripPlan): string[] {
  const expected = allocateCities(request.cities, request.travel_days);
  const errors: string[] = [];
  plan.days.forEach((day, index) => {
    const want = expected[index];
    if (want && day.city && day.city !== want) {
      errors.push(`第 ${index + 1} 天应在 ${want}，实际为 ${day.city}`);
    }
  });
  return errors;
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
