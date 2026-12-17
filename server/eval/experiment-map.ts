import type { MapProvider, Poi, RouteMode } from "../src/ports/index.ts";
import type { TripRequest } from "../src/contracts/index.ts";

export interface CityData { spots: Poi[]; hotels: string; weather: string }
export interface Snapshot {
  cities: Record<string, CityData>;
  routes: Record<string, number | null>;
}

export async function collectCity(map: MapProvider, city: string, request: TripRequest): Promise<CityData> {
  const catalog = new Map<string, Poi>();
  const queries = ["风景名胜", ...request.preferences.filter(p => !/轻松|室内|人文$/.test(p)).slice(0, 2)];
  const [general, ...special] = await Promise.all(queries.map(q => map.findPois!(q, city)));
  const rows = [general?.slice(0, 5), ...special.map(s => s?.slice(0, 4)), general];
  for (const list of rows) for (const p of list ?? []) {
    if (![p.city, p.district].some(c => c.replace(/市$/, "") === city.replace(/市$/, ""))) continue;
    if (/停车|售票|入口|出口|游客中心|卫生间|服务中心|公交站/.test(p.name)) continue;
    if (![...catalog.values()].some(q => q.name === p.name)) catalog.set(p.id, p);
  }
  const spots = [...catalog.values()].slice(0, 12);
  if (spots.length < 2) throw new Error(city + " 候选不足，需检查地图快照");
  const hotels = (await map.searchPoi("酒店", city)).split("\n").slice(0, 4).join("\n");
  return { spots, hotels, weather: "该历史日期无可用天气预报，请勿编造" };
}

// 同一城市共享同一候选池。每条有向路段只在首次请求时查询，后续各组复用。
// 评分时不传 live，缺失的数据一律计为未知。
export function snapshotMap(snapshot: Snapshot, live?: MapProvider, persist?: () => void): MapProvider {
  const pending = new Map<string, Promise<number | null>>();
  const cityData = (city: string) => snapshot.cities[city.replace(/市$/, "")];
  return {
    name: "snapshot",
    async findPois(query, city) {
      const pool = city ? cityData(city)?.spots ?? [] : Object.values(snapshot.cities).flatMap(c => c.spots);
      const exact = pool.filter(p => p.name === query);
      if (exact.length) return exact;
      if (!city) return [];
      const relevant = pool.filter(p => p.name.includes(query));
      return relevant.length ? relevant : pool;
    },
    async searchPoi(query, city) {
      const data = cityData(city);
      if (!data) return "未收录该城市";
      if (query.includes("酒店")) return data.hotels;
      return data.spots.map(p => `${p.name} | ${p.address} | POI ID: ${p.id} | ${p.location.longitude},${p.location.latitude}`).join("\n");
    },
    async geocode() { return null; },
    async getWeather(city) { return cityData(city)?.weather ?? "未知"; },
    async routeMinutes(a: Poi, b: Poi, mode: RouteMode) {
      const key = JSON.stringify([a.id, b.id, mode]);
      if (Object.hasOwn(snapshot.routes, key)) return snapshot.routes[key]!;
      if (!live?.routeMinutes) return null;
      if (!pending.has(key)) {
        pending.set(key, live.routeMinutes(a, b, mode).then(value => {
          snapshot.routes[key] = value;
          persist?.();
          return value;
        }));
      }
      return pending.get(key)!;
    },
  };
}
