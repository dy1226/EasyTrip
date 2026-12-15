/**
 * 子 agent 工具：把"景点 / 天气 / 酒店"搜集任务包装成主 agent 可调用的工具。
 *
 * 与旧版最大的区别：
 *  - 旧版在主循环里 for 城市 -> for 步骤 串行执行；
 *  - 这里主 agent 一次发起多个 tool call，pi 默认并行执行，
 *    墙钟时间约等于最慢的那个子任务，而不是三者之和。
 */

import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ContentSearchProvider, MapProvider } from "../../../ports/index.ts";

export interface SubAgentDeps {
  map: MapProvider;
  content: ContentSearchProvider;
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

/** 景点搜集：当前走高德 POI，未来可换成浏览器搜索。 */
export function createAttractionTool(deps: SubAgentDeps): AgentTool<object, unknown> {
  return {
    name: "attraction_agent",
    label: "景点搜集",
    description: "为指定城市搜集真实存在的景点（名称、地址、坐标）。输入城市名与可选的偏好关键词。",
    parameters: Type.Object({
      city: Type.String({ description: "城市名，例如 北京" }),
      keywords: Type.Optional(Type.String({ description: "偏好关键词，例如 博物馆、自然风光" })),
    }),
    execute: async (_toolCallId, params, signal) => {
      if (signal?.aborted) return { ...textResult("已取消，未执行景点搜集"), isError: true };
      const { city, keywords } = params as { city: string; keywords?: string };
      if (!city?.trim()) return { ...textResult("缺少参数 city"), isError: true };
      const text = await deps.content.searchAttractions(city.trim(), keywords ?? "", "zh");
      return textResult(text);
    },
  };
}

/** 天气查询：走高德 REST 天气接口。 */
export function createWeatherTool(deps: SubAgentDeps): AgentTool<object, unknown> {
  return {
    name: "weather_agent",
    label: "天气查询",
    description: "查询指定城市未来几天的天气（白天/夜间天气、温度、风力）。",
    parameters: Type.Object({ city: Type.String({ description: "城市名" }) }),
    execute: async (_toolCallId, params, signal) => {
      if (signal?.aborted) return { ...textResult("已取消，未执行天气查询"), isError: true };
      const { city } = params as { city: string };
      if (!city?.trim()) return { ...textResult("缺少参数 city"), isError: true };
      const text = await deps.map.getWeather(city.trim());
      return textResult(text);
    },
  };
}

/** 酒店推荐：走高德 POI 搜索。 */
export function createHotelTool(deps: SubAgentDeps): AgentTool<object, unknown> {
  return {
    name: "hotel_agent",
    label: "酒店推荐",
    description: "为指定城市推荐酒店（名称、地址、坐标、类型）。",
    parameters: Type.Object({
      city: Type.String({ description: "城市名" }),
      area: Type.Optional(Type.String({ description: "希望靠近的区域或景点" })),
    }),
    execute: async (_toolCallId, params, signal) => {
      if (signal?.aborted) return { ...textResult("已取消，未执行酒店搜索"), isError: true };
      const { city, area } = params as { city: string; area?: string };
      if (!city?.trim()) return { ...textResult("缺少参数 city"), isError: true };
      const keyword = area ? `${area} 酒店` : "酒店";
      const text = await deps.map.searchPoi(keyword, city.trim());
      return textResult(text);
    },
  };
}

export function createSubAgentTools(deps: SubAgentDeps): Array<AgentTool<object, unknown>> {
  return [createAttractionTool(deps), createWeatherTool(deps), createHotelTool(deps)];
}
