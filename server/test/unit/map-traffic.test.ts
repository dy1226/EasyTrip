import { it, expect, vi, afterEach } from "vitest";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MapTraffic, mapRedis, ttlSeconds } from "../../src/adapters/amap/traffic.ts";
import { loadConfig } from "../../src/config/index.ts";
import { AmapRestClient } from "../../src/adapters/amap/amap-rest.ts";
import { createLogger, SystemClock } from "../../src/adapters/system.ts";
import { setTimeout as delay } from "node:timers/promises";
import { SqliteCacheStore } from "../../src/adapters/persistence/sqlite-stores.ts";

// Vite 5 does not recognize node:sqlite; use Node's actual built-in binding.
vi.mock("node:sqlite", () => process.getBuiltinModule("node:sqlite"));
const clock = new SystemClock(),
  logger = createLogger("error");
const path = "/v3/place/text";
const data = { status: "1", pois: [{ id: "A", name: "公园", cityname: "苏州", location: "120,31" }] };
const cfg = () =>
  loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "traffic-")), VITE_AMAP_WEB_KEY: "fake", AMAP_QPS: "100" });
afterEach(() => vi.unstubAllGlobals());

it("结构化检索与规划文本共享一次实际请求，缓存不消耗配额", async () => {
  const fetch = vi.fn(async () => Response.json(data));
  vi.stubGlobal("fetch", fetch);
  const client = new AmapRestClient(cfg(), clock, logger);
  const results = await Promise.all(
    Array.from({ length: 100 }, (_, i) =>
      i % 2 ? client.findPois("公园", "苏州") : client.searchPoi("公园", "苏州"),
    ),
  );
  expect(results[0]).toContain("POI ID: A");
  expect(results[1]).toMatchObject([{ name: "公园" }]);
  await client.findPois("公园", "苏州");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(client.traffic.stats).toMatchObject({ attempts: 1, joined: 99, l1: 1 });
});

it("本地 SQLite 可跨实例复用，城市、API Key 和不同请求路径隔离", async () => {
  const config = cfg();
  const disk = new SqliteCacheStore(config);
  const load = vi.fn(async () => data);
  const a = new MapTraffic(clock, 3, { disk }),
    b = new MapTraffic(clock, 3, { disk });
  await a.read("a", path, { city: "杭州", keywords: "景点" }, load);
  await b.read("a", path, { keywords: "景点", city: "杭州" }, load);
  expect(b.stats.l2).toBe(1);
  await b.read("b", path, { city: "杭州", keywords: "景点" }, load);
  await b.read("a", path, { city: "北京", keywords: "景点" }, load);
  expect(load).toHaveBeenCalledTimes(3);
});

it("差异化有效期覆盖天气、酒店、地理编码和路线", () => {
  expect(ttlSeconds(path, {}, data)).toBe(86400);
  expect(ttlSeconds(path, { keywords: "西湖 酒店" }, data)).toBe(21600);
  expect(ttlSeconds("/v3/geocode/geo", {}, { status: "1", geocodes: [{ location: "1,2" }] })).toBe(86400);
  expect(ttlSeconds("/v3/weather/weatherInfo", {}, { status: "1", forecasts: [{ casts: [{}] }] })).toBe(1800);
  const route = { status: "1", route: { paths: [{ duration: "60" }] } };
  expect(ttlSeconds("/v3/direction/driving", {}, route)).toBe(300);
  expect(ttlSeconds("/v3/direction/walking", {}, route)).toBe(900);
  expect(ttlSeconds("/v3/direction/walking", {}, { status: "1", route: { paths: [] } })).toBe(0);
});

it("短时缓存合法空列表，失败不缓存，抛错后释放 SingleFlight", async () => {
  let now = 0;
  const cache = new MapTraffic({ now: () => now, sleep: async () => {} }, 3);
  const load = vi.fn(async () => ({ status: "1", pois: [] }));
  const read = () => cache.read("a", path, {}, load);
  await read();
  now = 59999;
  await read();
  expect(load).toHaveBeenCalledTimes(1);
  now++;
  await expect(
    cache.read("a", path, {}, async () => {
      throw Error("offline");
    }),
  ).rejects.toThrow("offline");
  await cache.read("a", path, {}, async () => null);
  await cache.read("a", path, {}, async () => ({ status: "0" }));
  await read();
  expect(cache.stats.loads).toBe(5);
});

it("LRU 淘汰最久未读条目，关闭缓存仍执行上游请求", async () => {
  const cache = new MapTraffic(clock, 3, { capacity: 2 });
  for (const city of ["a", "b", "a", "c", "b"]) await cache.read("a", path, { city }, async () => data);
  expect(cache.stats.loads).toBe(4);
  const off = new MapTraffic(clock, 3, { enabled: false });
  await Promise.all([1, 2].map(() => off.read("a", path, {}, async () => data)));
  expect(off.stats.loads).toBe(2);
});

it("限制等待许可的请求数量，释放后允许新请求", async () => {
  let t = 0;
  const cache = new MapTraffic(
    {
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
    },
    1,
  );
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => cache.acquire("fake")));
  expect(results.filter((r) => r.status === "rejected")).toHaveLength(2);
  await cache.acquire("fake");
  expect(cache.stats.attempts).toBe(11);
});

const redisTest = it.skipIf(!process.env.TEST_REDIS_URL);
redisTest("两个独立 Redis 客户端合并冷查询并复用二级缓存，断开后回退本机", async () => {
  const key = crypto.randomUUID();
  const connections = [
    mapRedis(process.env.TEST_REDIS_URL!, logger),
    mapRedis(process.env.TEST_REDIS_URL!, logger),
  ];
  try {
    await Promise.all(connections.map((r) => once(r, "ready")));
    const [a, b] = connections.map((redis) => new MapTraffic(clock, 3, { redis })) as [MapTraffic, MapTraffic];
    const load = vi.fn(async () => {
      await delay(60);
      return data;
    });
    await Promise.all([a, b].map((c) => c.read(key, path, {}, load)));
    expect(load).toHaveBeenCalledTimes(1);
    expect(a.stats.l2 + b.stats.l2).toBe(1);
    const c = new MapTraffic(clock, 3, { redis: connections[0] });
    await c.read(key, path, {}, load);
    expect(c.stats.l2).toBe(1);
    connections[0]!.disconnect();
    await delay(10);
    await c.acquire(key);
    await c.read(key, path, { city: "另一座城市" }, load);
    expect(load).toHaveBeenCalledTimes(2);
    expect(c.stats.fallbacks).toBeGreaterThan(0);
  } finally {
    connections.forEach((r) => r.disconnect());
  }
});

redisTest("旧持有者失去租约后不能覆盖新缓存，也不把旧值留在自己 L1", async () => {
  const redis = mapRedis(process.env.TEST_REDIS_URL!, logger);
  try {
    await once(redis, "ready");
    const credential = crypto.randomUUID();
    const a = new MapTraffic(clock, 10, { redis }),
      b = new MapTraffic(clock, 10, { redis });
    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256")
      .update(JSON.stringify([credential, path, []]))
      .digest("hex");
    const newer = { ...data, pois: [{ ...data.pois[0], name: "新地点" }] };
    await a.read(credential, path, {}, async () => {
      await redis.del("easytrip:amap:v1:{" + hash + "}:lease");
      await b.read(credential, path, {}, async () => newer);
      return data;
    });
    expect(await a.read(credential, path, {}, async () => data)).toEqual(newer);
    expect(a.stats.l2).toBe(1);
  } finally {
    redis.disconnect();
  }
});

redisTest("两实例共享每秒两次配额，不同凭证单独计数", async () => {
  const redis = mapRedis(process.env.TEST_REDIS_URL!, logger);
  try {
    await once(redis, "ready");
    const key = crypto.randomUUID();
    const a = new MapTraffic(clock, 2, { redis }),
      b = new MapTraffic(clock, 2, { redis });
    const start = Date.now();
    await Promise.all([a.acquire(key), b.acquire(key), a.acquire(key + "-other")]);
    expect(a.stats.limited + b.stats.limited).toBe(0);
    await b.acquire(key);
    expect(Date.now() - start).toBeGreaterThanOrEqual(980);
    expect(b.stats.limited).toBeGreaterThan(0);
  } finally {
    redis.disconnect();
  }
});
