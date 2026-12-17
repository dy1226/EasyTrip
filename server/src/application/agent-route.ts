import type { TripRequest } from "../contracts/index.ts";

export type AgentMode = "auto" | "single" | "multi";
const explanations = {
  forced: "服务配置指定",
  one_city: "单城行程",
  short_trip: "两日内短途行程",
  low_budget: "每城研究配额不足 3000 Token",
  multi_city: "多城且至少三天，适合并行研究",
};

// 与 Supervisor 使用相同的城市分组和研究配额。路由只读请求特征，不调用模型。
export function decideRoute(request: TripRequest, tokenBudget: number, mode: AgentMode = "auto") {
  const cities = new Map<string, number>();
  for (const stay of request.cities) {
    const city = stay.city;
    cities.set(city, (cities.get(city) ?? 0) + stay.days);
  }
  const perCity = Math.min(12_000, Math.floor(tokenBudget * 0.35 / cities.size));
  const choose = (route: Exclude<AgentMode,"auto">, reason: keyof typeof explanations) => ({
    route, reason, explanation: explanations[reason], cities, perCity,
  });
  if (mode !== "auto") return choose(mode, "forced");
  if (cities.size < 2) return choose("single", "one_city");
  if (request.travel_days < 3) return choose("single", "short_trip");
  // 第四阶段 36 个研究会话的均值约 2912 Token。阈值是启发式估计，不保证单轮不超支。
  if (perCity < 3_000) return choose("single", "low_budget");
  return choose("multi", "multi_city");
}
