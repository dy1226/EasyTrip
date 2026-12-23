import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { MapTraffic, mapRedis } from "../src/adapters/amap/traffic.ts";
import { AmapRestClient } from "../src/adapters/amap/amap-rest.ts";
import { createLogger, SystemClock } from "../src/adapters/system.ts";
import { loadConfig } from "../src/config/index.ts";

// Exercise the actual REST adapter with controlled latency and synthetic POIs. No remote map calls.
const logger = createLogger("error"),
  clock = new SystemClock();
const url = process.env.TEST_REDIS_URL;
const connections = url ? [mapRedis(url, logger), mapRedis(url, logger)] : [];
const original = globalThis.fetch;
let calls = 0;
const concurrency = 100,
  rounds = 10;
const config = loadConfig({ AMAP_QPS: "10000", DATA_DIR: process.env.TEMP ?? "." });
config.settings.vite_amap_web_key = crypto.randomUUID();
globalThis.fetch = async (input) => {
  const city = new URL(String(input)).searchParams.get("city");
  calls++;
  await delay(20);
  return Response.json({ status: "1", pois: [{ cityname: city, id: city, name: "公园", location: "120,31" }] });
};

async function bench(mode: string, unique: number, instances: number, hot: boolean) {
  const latencies: number[] = [];
  const prefix = crypto.randomUUID();
  let total = 0;
  for (let round = 0; round < rounds; round++) {
    const clients = Array.from({ length: instances }, (_, index) => {
      const traffic = new MapTraffic(clock, 10000, {
        enabled: mode !== "off",
        redis: instances > 1 ? connections[index] : undefined,
      });
      return new AmapRestClient(config, clock, logger, traffic);
    });
    const city = (i: number) => prefix + "-" + round + "-" + (i % unique);
    if (hot) await clients[0]!.findPois("公园", city(0));
    const before = calls;
    await Promise.all(
      Array.from({ length: concurrency }, async (_, i) => {
        const start = performance.now();
        const value = await clients[i % instances]!.findPois("公园", city(i));
        latencies.push(performance.now() - start);
        assert.equal(value?.[0]?.id, city(i));
      }),
    );
    total += calls - before;
  }
  latencies.sort((a, b) => a - b);
  const p = (n: number) => latencies[Math.ceil(latencies.length * n) - 1]!.toFixed(2);
  console.log([mode, unique, instances, latencies.length, total, p(0.5), p(0.95)].join("\t"));
  assert.equal(total, hot ? 0 : rounds * (mode === "off" ? concurrency : unique));
}

try {
  await Promise.all(connections.map((c) => once(c, "ready")));
  console.log("mode\tkeys\tclients\treads\tupstream\tp50_ms\tp95_ms");
  await bench("off", 1, 1, false);
  await bench("cold", 1, 1, false);
  await bench("hot", 1, 1, true);
  await bench("mixed", 10, 1, false);
  await bench("unique", 100, 1, false);
  if (url) await bench("redis", 1, 2, false);
} finally {
  globalThis.fetch = original;
  connections.forEach((c) => c.disconnect());
}
