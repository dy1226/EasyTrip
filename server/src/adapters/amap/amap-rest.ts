/**
 * 高德地图适配器：唯一的地图供应商（Google 支持已移除）。
 *
 * 两条通道：
 *  - REST（本文件）：天气、地理编码、POI 文本搜索，用于工具内部与降级；
 *  - MCP（`amap-mcp.ts`）：把 amap-mcp-server 的工具交给 agent 直接调用。
 *
 * 所有请求都经过令牌桶限速与熔断器。
 */

import type { Clock, Logger, MapProvider } from "../../ports/index.ts";
import type { AppConfig } from "../../config/index.ts";
import { CircuitBreaker } from "./circuit-breaker.ts";
import { TokenBucket } from "./limiter.ts";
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

  private readonly limiter: TokenBucket;
  private readonly breaker: CircuitBreaker;

  constructor(
    private readonly config: AppConfig,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {
    this.limiter = new TokenBucket(config.amap.qps, config.amap.qps, clock);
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
    if (!this.breaker.canRequest()) {
      this.logger.warn("[amap] 熔断中，快速失败");
      return null;
    }

    const url = new URL(path, AMAP_BASE);
    url.searchParams.set("key", this.apiKey);
    url.searchParams.set("output", "JSON");
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

    /** 单次请求：HTTP 层失败抛 AmapRequestError，业务失败返回带 status 的响应体。 */
    const fetchOnce = async (): Promise<T & { status?: string; info?: string }> => {
      await this.limiter.acquire();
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
      return (await response.json()) as T & { status?: string; info?: string };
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

  async searchPoi(keywords: string, city: string): Promise<string> {
    const data = await this.request<AmapPoiResponse>("/v3/place/text", {
      keywords,
      city,
      citylimit: "true",
      offset: "10",
      page: "1",
      extensions: "all",
    });
    const pois = data?.pois ?? [];
    if (pois.length === 0) return `高德未找到 POI: ${city} ${keywords}`;
    return pois
      .map((poi) => {
        const parts = [`名称: ${poi.name ?? ""}`, `地址: ${poi.address ?? ""}`];
        if (poi.location) {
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
