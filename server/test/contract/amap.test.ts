import { describe, expect, it } from "vitest";
import { AmapRestClient } from "../../src/adapters/amap/amap-rest.ts";
import { loadConfig } from "../../src/config/index.ts";
import type { Clock, Logger } from "../../src/ports/index.ts";

/**
 * 高德契约测试：用录制好的响应替代真实网络。
 * 关注"我们依赖的字段形状"而不是高德实现细节。
 */

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const clock: Clock = { now: () => 0, sleep: async () => {} };

const config = (key: string) => loadConfig({ DATA_DIR: process.env.TEMP ?? ".", VITE_AMAP_WEB_KEY: key });

function mockFetch(payload: unknown, status = 200) {
  const calls: string[] = [];
  const fetchMock = async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
  };
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return calls;
}

describe("AmapRestClient（契约）", () => {
  it("结构化 POI 保留 ID 和行政区，丢弃缺失或非法坐标", async () => {
    mockFetch({ status: "1", pois: [
      { id: "A", name: "西湖", cityname: "杭州市", adname: "西湖区", location: "120.14,30.25" },
      { id: "B", name: "西湖", location: "181,0" }, { name: "无坐标", location: [] },
    ] });
    const client = new AmapRestClient(config("test-key"), clock, logger);
    expect(await client.findPois("西湖", "杭州")).toMatchObject([
      { id: "A", city: "杭州市", district: "西湖区", location: { longitude: 120.14, latitude: 30.25 } },
    ]);
  });

  it("路线区分公交与步行驾车，秒向上取整，空响应不算零分钟", async () => {
    const p = { id: "A", name: "景点", city: "杭州", district: "", address: "",
      location: { longitude: 120.14, latitude: 30.25 } };
    const client = new AmapRestClient(config("test-key"), clock, logger);
    const calls = mockFetch({ status: "1", route: { transits: [{ duration: "121" }], paths: [{ duration: "120" }] } });
    expect(await client.routeMinutes(p, p, "transit")).toBe(3);
    expect(calls[0]).toContain("/transit/integrated");
    expect(await client.routeMinutes(p, p, "walking")).toBe(2);
    mockFetch({ status: "1", route: { paths: [] } });
    expect(await client.routeMinutes(p, p, "driving")).toBeNull();
  });

  it("解析地理编码 location 字符串", async () => {
    const calls = mockFetch({ status: "1", geocodes: [{ location: "120.155070,30.274084" }] });
    const client = new AmapRestClient(config("test-key"), clock, logger);
    const result = await client.geocode("西湖", "杭州");
    expect(result).toEqual({ longitude: 120.15507, latitude: 30.274084 });
    expect(calls[0]).toContain("/v3/geocode/geo");
    expect(calls[0]).toContain("key=test-key");
  });

  it("地理编码失败返回 null 而不是默认坐标", async () => {
    mockFetch({ status: "1", geocodes: [] });
    const client = new AmapRestClient(config("test-key"), clock, logger);
    expect(await client.geocode("不存在的地方", "杭州")).toBeNull();
  });

  it("解析天气 casts", async () => {
    mockFetch({
      status: "1",
      forecasts: [
        {
          casts: [
            {
              date: "2026-03-01",
              dayweather: "晴",
              nightweather: "多云",
              daytemp: "18",
              nighttemp: "9",
              daywind: "东北",
              daypower: "3",
            },
          ],
        },
      ],
    });
    const client = new AmapRestClient(config("test-key"), clock, logger);
    const text = await client.getWeather("杭州");
    expect(text).toContain("2026-03-01");
    expect(text).toContain("晴");
    expect(text).toContain("18");
  });

  it("解析 POI 搜索并包含坐标", async () => {
    mockFetch({
      status: "1",
      pois: [{ name: "西湖", address: "西湖区", location: "120.14,30.25", type: "风景名胜", tel: "" }],
    });
    const client = new AmapRestClient(config("test-key"), clock, logger);
    const text = await client.searchPoi("景点", "杭州");
    expect(text).toContain("西湖");
    expect(text).toContain("120.14,30.25");
  });

  it("未配置 Key 时不发请求", async () => {
    const calls = mockFetch({ status: "1" });
    const client = new AmapRestClient(config(""), clock, logger);
    expect(await client.getWeather("杭州")).toBe("高德天气无数据: 杭州");
    expect(calls).toHaveLength(0);
  });

  it("status=0（密钥失效）返回 null 且不抛错", async () => {
    mockFetch({ status: "0", info: "INVALID_USER_KEY" });
    const client = new AmapRestClient(config("bad-key"), clock, logger);
    expect(await client.geocode("西湖", "杭州")).toBeNull();
  });
});
