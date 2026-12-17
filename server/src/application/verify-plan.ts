import type { TripPlan, TripRequest } from "../contracts/index.ts";
import type { MapProvider, Poi, RouteMode } from "../ports/index.ts";
import type { PlanIssue } from "../domain/itinerary.ts";

type Day = TripPlan["days"][number];
type Verification = NonNullable<Day["verification"]>;
type Evidence = Verification["pois"][number];
const normalize = (s: string) => s.normalize("NFKC").replace(/\s/g, "").toLowerCase();
const cityName = (s: string) => normalize(s).replace(/市$/, "");
const money = (n: number) => Math.round(n * 100) / 100;

export function recalculateBudget(plan: TripPlan, limit?: number): PlanIssue[] {
  const previous = plan.budget;
  const days = plan.days;
  const nights = days.slice(0, -1);
  const warnings: string[] = [];
  const attractions = days.flatMap(d => d.attractions);
  const meals = days.flatMap(d => d.meals);
  if (!previous?.total_transportation && days.some(d => d.attractions.length > 1))
    warnings.push("市内交通费按零元估算，请确认");
  if (!previous?.total_inter_city_transport && new Set(days.map(d => d.city)).size > 1)
    warnings.push("城际交通费用待确认");
  if (nights.some(d => !d.hotel?.estimated_cost)) warnings.push("部分住宿费用待确认");
  if (meals.some(m => !m.estimated_cost)) warnings.push("部分餐费待确认");
  if (attractions.some(a => !a.ticket_price)) warnings.push("零元门票按免费估算，请确认");
  const b = {
    total_attractions: money(attractions.reduce((n, a) => n + a.ticket_price, 0)),
    total_hotels: money(nights.reduce((n, d) => n + (d.hotel?.estimated_cost ?? 0), 0)),
    total_meals: money(meals.reduce((n, m) => n + m.estimated_cost, 0)),
    total_transportation: previous?.total_transportation ?? 0,
    total_inter_city_transport: previous?.total_inter_city_transport ?? 0,
  };
  const total = money(Object.values(b).reduce((a, n) => a + n, 0));
  plan.budget = { ...b, total };
  plan.budget_warnings = warnings;
  return limit !== undefined && total > limit
    ? [{ code: "BUDGET_LIMIT", message: `重算费用 ${total} 元超过上限 ${limit} 元，请降低明细费用` }] : [];
}

function routeMode(transport: string): RouteMode {
  if (/自驾|驾车|打车|出租车/.test(transport)) return "driving";
  if (/步行|徒步/.test(transport)) return "walking";
  return "transit";
}

/** 每个任务独立缓存已取得的证据，自动修复时只请求新增景点与路段。 */
export function createVerifier(map: MapProvider, request?: TripRequest, signal?: AbortSignal,
  research: { city: string; candidates: Poi[] }[] = []) {
  const queries = new Map<string, Poi[]>();
  const routes = new Map<string, number>();
  async function lookup(name: string, city: string) {
    const key = JSON.stringify([city, name]);
    if (queries.has(key)) return queries.get(key)!;
    signal?.throwIfAborted();
    const result = await map.findPois?.(name, city).catch(() => null);
    if (result) queries.set(key, result);
    return result;
  }

  async function match(spot: Day["attractions"][number], city: string): Promise<[Evidence, Poi?]> {
    const unknown = (reason: string): [Evidence] => [{ status: "unknown", reason }];
    // 中文展示名优先，避免简称把另一处同名景点当成目标。
    const name = /[\u3400-\u9fff]/.test(spot.name) ? spot.name.trim() : spot.name_zh.trim() || spot.name.trim();
    // 仅复用本任务由地图返回、且 ID 和名称同时匹配的候选，模型不提供证据本身。
    const selected = research.find(r => r.city === city)?.candidates.find(p =>
      p.id === spot.poi_id && normalize(p.name) === normalize(name));
    const local = selected ? [selected] : await lookup(name, city);
    if (!local) return unknown("地图暂不可用");
    const sameName = (p: Poi) => normalize(p.name) === normalize(name);
    const sameCity = (p: Poi) => [p.city, p.district].some(s => cityName(s) === cityName(city));
    const candidates = local.filter(p => sameName(p) && sameCity(p));
    const idMatch = local.find(p => p.id === spot.poi_id);
    if (idMatch && idMatch.city && !sameCity(idMatch))
      return [{ status: "conflict", reason: `${name} 的 POI 属于${idMatch.city}，与${city}不符` }];
    let poi = candidates.find(p => p.id === spot.poi_id);
    if (!poi && candidates.length === 1) poi = candidates[0];
    if (!poi && candidates.length > 1) {
      const nearby = candidates.filter(p => spot.location &&
        Math.hypot(p.location.longitude - spot.location.longitude, p.location.latitude - spot.location.latitude) < 0.002);
      if (nearby.length !== 1) return unknown("存在同名景点，需确认地址");
      poi = nearby[0];
    }
    if (!poi) {
      // 只有明确的异地 ID 才证明冲突。搜索缺失不能证明景点不存在。
      const national = spot.poi_id ? await lookup(name, "") : [];
      const wrong = [...local, ...(national ?? [])].find(p => p.id === spot.poi_id && p.city && !sameCity(p));
      if (wrong) return [{ status: "conflict", reason: `${name} 的 POI 属于${wrong.city}，与${city}不符` }];
      return unknown("未找到可唯一匹配的本地景点");
    }
    spot.poi_id = poi.id;
    spot.location = poi.location;
    if (poi.address) spot.address = poi.address;
    return [{ status: "verified", id: poi.id, name: poi.name, city: poi.city }, poi];
  }

  async function verifyDay(day: Day): Promise<PlanIssue[]> {
    const issues: PlanIssue[] = [];
    const mode = routeMode(request?.transportation ?? "");
    const day_index = day.day_index;
    if (day.attractions.some(a => a.visit_duration <= 0)) {
      issues.push({ code: "VISIT_DURATION", day_index, message: `第 ${day_index + 1} 天游玩时长必须大于零` });
    }
    const verify: Verification = {
      source: "amap", pois: [], routes: [],
      known_minutes: Math.ceil(day.attractions.reduce((n, a) => n + a.visit_duration, 0)),
      limit_minutes: request?.daily_minutes ?? 600,
    };
    let prev: Poi | undefined;
    for (const [i, spot] of day.attractions.entries()) {
      signal?.throwIfAborted();
      const [evidence, poi] = await match(spot, day.city);
      verify.pois.push(evidence);
      if (!poi) {
        delete spot.location;
        delete spot.poi_id;
      }
      if (evidence.status === "conflict") issues.push({ code: "POI_CITY", day_index, message: evidence.reason! });
      if (i > 0) {
        let minutes: number | null = null;
        if (prev && poi) {
          const key = JSON.stringify([mode, prev.id, poi.id]);
          minutes = routes.get(key) ?? await map.routeMinutes?.(prev, poi, mode).catch(() => null) ?? null;
          if (minutes !== null) routes.set(key, minutes);
        }
        verify.routes.push({ mode, minutes, reason: minutes !== null ? undefined :
          !prev || !poi ? "路段端点待确认" : "地图未返回交通时间" });
        verify.known_minutes += minutes ?? 0;
      }
      prev = poi;
    }
    day.verification = verify;
    if (verify.known_minutes > verify.limit_minutes) issues.push({
      code: "TIME_LIMIT", day_index,
      message: `第 ${day_index + 1} 天游玩及已知路程共 ${verify.known_minutes} 分钟，超过 ${verify.limit_minutes} 分钟，请精简景点`,
    });
    return issues;
  }

  return async (plan: TripPlan): Promise<PlanIssue[]> => {
    const issues = recalculateBudget(plan, request?.budget_limit);
    // 独立日期可以并行核实。高德适配器仍负责全局 QPS。
    for (let i = 0; i < plan.days.length; i += 3) {
      const group = await Promise.all(plan.days.slice(i, i + 3).map(verifyDay));
      issues.push(...group.flat());
    }
    signal?.throwIfAborted();
    return issues;
  };
}

export type VerifyPlan = ReturnType<typeof createVerifier>;
