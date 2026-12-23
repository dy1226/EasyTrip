import { selectSuite } from "./suite.ts";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { normalizeTripRequest } from "../src/contracts/index.ts";
import { loadConfig } from "../src/config/index.ts";
import { AmapRestClient } from "../src/adapters/amap/amap-rest.ts";
import { SystemClock, createLogger } from "../src/adapters/system.ts";
import { collectCity, type Snapshot } from "./experiment-map.ts";

export const batch = process.env.EVAL_BATCH || "phase4";
if (!/^[a-z0-9_-]+$/i.test(batch)) throw Error("无效的批次名");
export const root = resolve(import.meta.dirname, "recorded", batch);
export const snapshotPath = resolve(root, "map.json");
export const read = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8"));
export function save(path: string, data: unknown) {
  writeFileSync(path + ".tmp", JSON.stringify(data, null, 2) + "\n");
  renameSync(path + ".tmp", path);
}
export const variants = ["original", "single", "multi"] as const;
export type Variant = typeof variants[number];
export const fileOf = (id: string, variant: Variant | "auto" | "full" | "compact" | "focused") => resolve(root, id + "." + variant + ".json");
export const cases = readdirSync(resolve(import.meta.dirname, "cases")).filter(f => f.endsWith(".json")).sort().flatMap(f => {
  const raw = read<{name: string; request: unknown; fixture_only?: boolean}>(resolve(import.meta.dirname, "cases", f));
  return raw.fixture_only ? [] : [{ id: f.slice(0, -5), name: raw.name, request: normalizeTripRequest(raw.request) }];
});
export function settings() {
  for (const file of ["../../.env", "../.env"]) {
    const path = resolve(import.meta.dirname, file);
    if (existsSync(path)) { process.loadEnvFile(path); break; }
  }
  const config = loadConfig();
  config.dataDir = resolve(root, "runtime");
  return config;
}
export function liveMap(config: ReturnType<typeof settings>) {
  return new AmapRestClient(config, new SystemClock(), createLogger("error"));
}

async function capture() {
  if (process.argv.includes("--holdout") && !process.env.EVAL_BATCH)
    throw Error("请为新请求指定独立的 EVAL_BATCH");
  mkdirSync(root, { recursive: true });
  const snapshot: Snapshot = existsSync(snapshotPath) ? read(snapshotPath) : { cities: {}, routes: {} };
  const map = liveMap(settings());
  const requests = selectSuite(cases) ?? (process.argv.includes("--holdout") ? (await import("./route-cases.ts")).holdoutCases : cases);
  for (const { request } of requests) for (const { city } of request.cities) {
    if (snapshot.cities[city]) continue;
    snapshot.cities[city] = await collectCity(map, city, request);
    save(snapshotPath, snapshot);
    console.log(city, snapshot.cities[city].spots.length);
  }
}

if (process.argv.includes("--capture")) await capture();
