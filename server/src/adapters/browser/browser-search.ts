/**
 * 浏览器搜索通道（替代小红书爬取）。
 *
 * 当前为占位实现：默认不启用，返回明确提示。
 * 后续可在此实现：
 *  - 调用浏览器自动化 MCP（如 xiaohongshu-mcp）搜索游记；
 *  - 或普通搜索引擎 + 网页读取。
 *
 * 接口与 `ContentSearchProvider` 对齐，替换实现即可，不影响上层。
 */

import type { ContentSearchProvider, Logger, MapProvider } from "../../ports/index.ts";

export interface BrowserSearchOptions {
  /** 是否启用浏览器搜索；默认 false，用高德 POI 作为景点来源。 */
  enabled: boolean;
  /** 可注入的搜索实现（测试或后续接入 MCP 时使用）。 */
  impl?: ContentSearchProvider;
}

/**
 * 默认景点来源：高德 POI 搜索。
 * 在没有小红书/浏览器搜索的情况下，用地图 POI 作为可信的结构化来源。
 */
export class AmapPoiSearchProvider implements ContentSearchProvider {
  readonly name = "amap-poi";

  constructor(private readonly map: MapProvider) {}

  async searchAttractions(city: string, keywords: string, _language: string): Promise<string> {
    const keyword = keywords.trim() || "景点";
    const [poiText, geoHint] = await Promise.all([
      this.map.searchPoi(`${keyword} 景点`, city),
      this.map.geocode(`${city}${keyword}`, city),
    ]);
    const hint = geoHint
      ? `\n城市参考坐标: ${geoHint.longitude},${geoHint.latitude}`
      : "";
    return `高德 POI 搜索结果（${city} · ${keyword}）:\n${poiText}${hint}`;
  }
}

/** 浏览器搜索占位：接口就绪，实现可插拔。 */
export class BrowserSearchProvider implements ContentSearchProvider {
  readonly name = "browser-search";

  constructor(
    private readonly options: BrowserSearchOptions,
    private readonly logger: Logger,
  ) {}

  async searchAttractions(city: string, keywords: string, language: string): Promise<string> {
    if (this.options.impl) {
      return this.options.impl.searchAttractions(city, keywords, language);
    }
    this.logger.info("[browser-search] 未配置浏览器搜索实现，返回空结果");
    return `浏览器搜索尚未接入（${city} · ${keywords}）。请配置搜索 MCP 或使用高德 POI 来源。`;
  }
}
