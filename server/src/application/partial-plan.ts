import { BudgetSchema, DayPlanSchema, type TripPlan, type TripRequest } from "../contracts/index.ts";
import { allocateCities, enumerateDates, planIssues, type PlanIssue } from "../domain/itinerary.ts";
import { recalculateBudget, type VerifyPlan } from "./verify-plan.ts";

export interface Failure { day_index: number; reason: string }
export type PartialPlan = TripPlan & { recovery: { version: number; failed: Failure[] } };
type Candidate = { plan: unknown; issues: PlanIssue[] };

function emptyDay(day_index: number, date: string, city: string) {
  return DayPlanSchema.parse({ day_index, date, city });
}

/** 只保留日期、城市、内容均有效的日期。缺失日由请求生成占位，绝不展示冲突内容。 */
export async function salvage(request: TripRequest, records: Candidate[], verify: VerifyPlan): Promise<PartialPlan | undefined> {
  const dates = enumerateDates(request.start_date, request.travel_days);
  const cities = allocateCities(request.cities, request.travel_days);
  const failed: Failure[] = [];
  const latest = [...records].reverse();
  const drafts = latest.flatMap(({ plan }) => {
    const candidate = plan as { days?: unknown; budget?: unknown } | null;
    if (!Array.isArray(candidate?.days)) return [];
    const days = candidate.days.flatMap(raw => {
      const parsed = DayPlanSchema.safeParse(raw);
      return parsed.success ? [parsed.data] : [];
    });
    return days.length ? [{ days, budget: BudgetSchema.safeParse(candidate.budget).data }] : [];
  });
  if (!drafts.length) return;
  const candidates = drafts.flatMap(draft => draft.days);
  const days = dates.map((date, day_index) => {
    const city = cities[day_index]!;
    const day = candidates.find(d => d.day_index === day_index && d.date === date && d.city === city);
    return day ?? emptyDay(day_index, date, city);
  });
  const plan: TripPlan = {
    city: cities[0]!, cities: request.cities.map(s => s.city), days,
    start_date: request.start_date, end_date: request.end_date,
    overall_suggestions: "", weather_info: [], budget: drafts[0]!.budget,
  };
  const issues = [...planIssues(plan, request), ...await verify(plan)];
  for (const [i, day] of days.entries()) {
    if (i && day.city !== days[i - 1]!.city && (!day.is_transfer_day || !day.transfer_info.trim())) {
      issues.push({ day_index: i, code: "TRANSFER", message: "缺少与前一城市的交通衔接说明" });
    }
  }
  for (const [i, day] of days.entries()) {
    const errors = issues.filter(e => e.day_index === i);
    if (!errors.length) continue;
    const reason = latest.flatMap(r => r.issues).find(e => e.day_index === i)?.message ??
      (day.attractions.length ? errors[0]!.message : "缺少符合该日期及城市的行程");
    failed.push({ day_index: i, reason });
    days[i] = emptyDay(i, day.date, day.city);
  }
  if (!failed.length || failed.length === days.length || recalculateBudget(plan, request.budget_limit).length) return;
  return { ...plan, recovery: { version: 1, failed } };
}

export function retryRequest(request: TripRequest, partial: PartialPlan, index: number): TripRequest {
  const day = partial.days[index]!;
  const remaining = request.budget_limit === undefined ? undefined :
    Math.max(0, request.budget_limit - (partial.budget?.total ?? 0));
  return {
    ...request, city: day.city, cities: [{ city: day.city, days: 1 }], travel_days: 1,
    start_date: day.date, end_date: day.date, budget_limit: remaining || undefined,
  };
}

export function retryContext(request: TripRequest, partial: PartialPlan, index: number) {
  const adjacent = partial.days.filter(d => Math.abs(d.day_index - index) === 1).map(d => ({
    date: d.date, city: d.city, hotel: d.hotel?.name,
    attractions: d.attractions.map(a => a.name), transfer: d.transfer_info,
  }));
  const remaining = request.budget_limit === undefined ? "未设限" :
    Math.max(0, request.budget_limit - (partial.budget?.total ?? 0)) + "元";
  return `仅重做原行程第${index + 1}天，提交 day_index=0。剩余预算${remaining}，全程交通费已预留。
失败原因：${partial.recovery.failed.find(f => f.day_index === index)?.reason}
相邻行程（只读）：${JSON.stringify(adjacent)}。与前一天不同城市时标注 is_transfer_day 并写明衔接方式。`;
}

export function mergeDay(request: TripRequest, original: PartialPlan, replacement: TripPlan, index: number): TripPlan | PartialPlan {
  const { recovery, ...plan } = structuredClone(original);
  const expected = plan.days[index]!;
  const day = replacement.days[0];
  if (replacement.days.length !== 1 || !day || day.date !== expected.date || day.city !== expected.city)
    throw new Error("重试结果与原日期或城市不符");
  if (index > 0 && plan.days[index - 1]!.city !== day.city && (!day.is_transfer_day || !day.transfer_info.trim()))
    throw new Error("缺少与前一城市的交通衔接说明");
  plan.days[index] = { ...day, day_index: index };
  const failed = recovery.failed.filter(f => f.day_index !== index);
  const pending = new Set(failed.map(f => f.day_index));
  const next = plan.days[index + 1];
  if (next && !pending.has(index + 1) && day.city !== next.city && (!next.is_transfer_day || !next.transfer_info.trim()))
    throw new Error("缺少与后一城市的交通衔接说明");
  const issues = [...recalculateBudget(plan, request.budget_limit), ...planIssues(plan, request)]
    .filter(issue => issue.day_index === undefined || !pending.has(issue.day_index));
  if (issues.length) throw new Error(issues[0]!.message);
  return failed.length ? { ...plan, recovery: { version: recovery.version + 1, failed } } : plan;
}
