/**
 * 高德地图适配器：唯一的地图供应商（Google 支持已移除）。
 *
 * 两条通道：
 *  - REST（本文件）：天气、地理编码、POI 文本搜索，用于工具内部与降级；
 *  - MCP（`amap-mcp.ts`）：把 amap-mcp-server 的工具交给 agent 直接调用。
 *
 * 所有请求都经过令牌桶限速与熔断器。
 */

import type { Clock, Logger, MapProvider, Poi, RouteMode } from "../../ports/index.ts";
import type { AppConfig } from "../../config/index.ts";
import { CircuitBreaker } from "./circuit-breaker.ts";
import { MapTraffic, MapOverloaded } from "./traffic.ts";
import { withRetry } from "./retry.ts";
import { currentTracer } from "../observability/context.ts";

const AMAP_BASE = "https://restapi.amap.com";
const REQUEST_TIMEOUT_MS = 8000;

/** 高德请求错误：区分"可重试"（网络/超时/5xx/429）与"不可重试"（其余 4xx、业务失败）。 */
export class AmapRequestError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = "AmapRequestError";
  }
}

interface AmapGeocodeResponse {
  status?: string;
  info?: string;
  geocodes?: Array<{ location?: string }>;
}

interface AmapWeatherResponse {
  status?: string;
  info?: string;
  forecasts?: Array<{ casts?: Array<Record<string, string>> }>;
}

interface AmapPoiResponse {
  status?: string;
  info?: string;
  pois?: Array<Record<string, string>>;
}

export class AmapRestClient implements MapProvider {
  readonly name = "amap";

  private readonly breaker: CircuitBreaker;

  constructor(
    private readonly config: AppConfig,
    private readonly clock: Clock,
    private readonly logger: Logger,
    readonly traffic = new MapTraffic(clock, config.amap.qps, {
      enabled: config.amap.cacheEnabled, capacity: config.amap.capacity,
    }),
  ) {
    this.breaker = new CircuitBreaker(clock, {
      name: "amap-rest",
      failureThreshold: 5,
      cooldownMs: 30_000,
    });
  }

  private get apiKey(): string {
    return this.config.settings.vite_amap_web_key;
  }

  private async request<T>(path: string, params: Record<string, string>): Promise<T | null> {
    if (!this.apiKey) {
      this.logger.warn("[amap] 未配置高德 Web Key，跳过请求");
      return null;
    }
    const credential = this.apiKey;
    const tracer = currentTracer();
    const lookup = tracer?.startSpan("map.lookup");
    const read = async () => {
      const result = await this.traffic.read(credential, path, params, () => this.fetchMap<T>(path, params, credential),
        source => lookup?.setAttribute("cache.source", source));
      if (result === null) lookup?.setAttribute("failed", true);
      return result;
    };
    return tracer && lookup ? tracer.withSpan(lookup,read) : read();
  }

  private async fetchMap<T>(path: string, params: Record<string, string>, credential: string): Promise<T | null> {
    if (!this.breaker.canRequest()) {
      this.logger.warn("[amap] 熔断中，快速失败");
      return null;
    }

    const url = new URL(path, AMAP_BASE);
    url.searchParams.set("key", credential);
    url.searchParams.set("output", "JSON");
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

    /** 单次请求：HTTP 层失败抛 AmapRequestError，业务失败返回带 status 的响应体。 */
    const fetchOnce = async (): Promise<T & { status?: string; info?: string }> => {
      await this.traffic.acquire(credential);
      let response: Response;
      try {
        response = await fetch(url, {
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: { "User-Agent": "EasyTrip/1.0" },
        });
      } catch (error) {
        // 网络错误 / 超时：可重试。
        throw new AmapRequestError(`网络异常: ${(error as Error).message}`, true);
      }
      if (!response.ok) {
        // 5xx 与 429 可重试；其余 4xx 是请求本身的问题，重试没有意义。
        const retryable = response.status >= 500 || response.status === 429;
        throw new AmapRequestError(`HTTP ${response.status}`, retryable, response.status);
      }
      const data = await response.json() as T & { status?: string; info?: string; infocode?: string };
      if (["10004", "10016", "10019", "10020", "10021"].includes(data.infocode ?? "")) {
        throw new AmapRequestError("高德暂时限流或服务繁忙", true);
      }
      return data;
    };

    const tracer = currentTracer();
    const requestSpan = tracer?.startSpan(`amap${path}`, undefined, { path });
    let retries = 0;
    try {
      const data = await withRetry(fetchOnce, {
        attempts: this.config.amap.retryAttempts,
        baseMs: this.config.amap.retryBaseMs,
        jitterMs: this.config.amap.retryBaseMs,
        clock: this.clock,
        isRetryable: (error) => error instanceof AmapRequestError && error.retryable,
        onRetry: ({ attempt, error, delayMs }) => {
          retries += 1;
          this.logger.warn(`[amap] 第 ${attempt} 次重试 ${path}（${delayMs}ms 后）: ${(error as Error).message}`);
        },
      });
      requestSpan?.setAttribute("retries", retries);
      if (data.status !== "1") {
        // status=0 通常是 key 无效/配额耗尽：属于业务失败，不应触发熔断。
        this.logger.warn(`[amap] 接口返回失败: ${path} info=${data.info ?? "unknown"}`);
        requestSpan?.setAttribute("business_error", data.info ?? "unknown");
        return null;
      }
      this.breaker.onSuccess();
      requestSpan?.setAttribute("ok", true);
      return data;
    } catch (error) {
      if (error instanceof MapOverloaded) {
        requestSpan?.setAttribute("overloaded", true);
        this.logger.warn("[amap] 请求积压，跳过本次查询");
        return null;
      }
      this.breaker.onFailure();
      this.logger.warn(`[amap] 请求失败（已重试）: ${path} ${(error as Error).message}`);
      requestSpan?.setAttribute("retries", retries);
      requestSpan?.setAttribute("failed", true);
      return null;
    } finally {
      requestSpan?.end();
    }
  }

  async getWeather(city: string): Promise<string> {
    const cleanCity = city.split("-").pop()?.trim() || city;
    const data = await this.request<AmapWeatherResponse>("/v3/weather/weatherInfo", {
      city: cleanCity,
      extensions: "all",
    });
    const casts = data?.forecasts?.[0]?.casts ?? [];
    if (casts.length === 0) return `高德天气无数据: ${city}`;
    return casts
      .map(
        (cast) =>
          `${cast.date ?? ""}: 白天${cast.dayweather ?? ""} ${cast.daytemp ?? ""}°C, ` +
          `夜间${cast.nightweather ?? ""} ${cast.nighttemp ?? ""}°C, ` +
          `${cast.daywind ?? ""}风 ${cast.daypower ?? ""}`,
      )
      .join("\n");
  }

  async geocode(address: string, city: string): Promise<{ longitude: number; latitude: number } | null> {
    const data = await this.request<AmapGeocodeResponse>("/v3/geocode/geo", {
      address,
      ...(city ? { city } : {}),
    });
    const location = data?.geocodes?.[0]?.location;
    if (!location) return null;
    const [lon, lat] = location.split(",").map(Number);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
    return { longitude: lon!, latitude: lat! };
  }

  private async rawPois(keywords: string, city: string) {
    const data = await this.request<AmapPoiResponse>("/v3/place/text", {
      keywords,
      ...(city ? { city, citylimit: "true" } : {}),
      offset: "10",
      page: "1",
      extensions: "all",
    });
    return Array.isArray(data?.pois) ? data.pois : null;
  }

  async findPois(keywords: string, city: string): Promise<Poi[] | null> {
    const raw = await this.rawPois(keywords, city);
    if (!raw) return null;
    const text = (v: unknown) => typeof v === "string" ? v.trim() : "";
    return raw.flatMap(p => {
      const coords = text(p.location).split(",");
      if (coords.length !== 2 || coords.some(v => !v.trim()) || !text(p.id) || !text(p.name)) return [];
      const longitude = Number(coords[0]), latitude = Number(coords[1]);
      if (!(Math.abs(longitude) <= 180 && Math.abs(latitude) <= 90)) return [];
      return [{ id: p.id!, name: p.name!, city: text(p.cityname), district: text(p.adname),
        address: text(p.address), location: { longitude, latitude } }];
    });
  }

  async routeMinutes(from: Poi, to: Poi, mode: RouteMode): Promise<number | null> {
    const point = (p: Poi) => `${p.location.longitude},${p.location.latitude}`;
    const path = mode === "transit" ? "transit/integrated" : mode;
    type Path = { duration?: string };
    const data = await this.request<{ route?: { paths?: Path[]; transits?: Path[] } }>(
      "/v3/direction/" + path, {
        origin: point(from), destination: point(to),
        ...(mode === "transit" ? { city: from.city, cityd: to.city } : {}),
      });
    const options = mode === "transit" ? data?.route?.transits : data?.route?.paths;
    const seconds = Number(options?.[0]?.duration);
    return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds / 60) : null;
  }

  async searchPoi(keywords: string, city: string): Promise<string> {
    const pois = await this.rawPois(keywords, city) ?? [];
    if (pois.length === 0) return `高德未找到 POI: ${city} ${keywords}`;
    return pois
      .map((poi) => {
        const parts = [`名称: ${poi.name ?? ""}`, `地址: ${poi.address ?? ""}`];
        if (poi.id) parts.push("POI ID: " + poi.id);
        if (poi.cityname) parts.push("城市: " + poi.cityname);
        if (typeof poi.location === "string") {
          const [lon, lat] = poi.location.split(",");
          parts.push(`坐标: ${lon},${lat}`);
        }
        if (poi.type) parts.push(`类型: ${poi.type}`);
        if (poi.tel) parts.push(`电话: ${poi.tel}`);
        return parts.join(" | ");
      })
      .join("\n");
  }
}
