import { createHash, randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import type { CacheStore, Clock, Logger } from "../../ports/index.ts";
import { TokenBucket } from "./limiter.ts";

type Query = Record<string, string>;
type Source = (source: "disabled" | "l1" | "l2" | "joined" | "upstream") => void;
type Entry = { expires: number; value: unknown };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

// Only cache successful and recognizable responses. Empty POI lists are distinct from failed requests.
export function ttlSeconds(path: string, params: Query, value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  const data = value as {
    status?: string;
    pois?: unknown[];
    geocodes?: { location?: string }[];
    forecasts?: { casts?: unknown[] }[];
    route?: { paths?: { duration: string }[]; transits?: { duration: string }[] };
  };
  if (data.status !== "1") return 0;
  switch (path) {
    case "/v3/place/text":
      if (!Array.isArray(data.pois) || data.pois.some((p) => !p || typeof p !== "object" || !("name" in p)))
        return 0;
      if (!data.pois.length) return 60;
      return params.keywords?.includes("酒店") ? 21600 : 86400;
    case "/v3/geocode/geo":
      return data.geocodes?.[0]?.location ? 86400 : 0;
    case "/v3/weather/weatherInfo":
      return data.forecasts?.[0]?.casts?.length ? 1800 : 0;
    default: {
      const route = path.endsWith("/integrated") ? data.route?.transits : data.route?.paths;
      return Number(route?.[0]?.duration) > 0 ? (path.endsWith("/driving") ? 300 : 900) : 0;
    }
  }
}

// Redis serializes the lookup and lease acquisition. PTTL avoids extending stale L2 values in L1.
const lookup = `
local value=redis.call('GET',KEYS[1])
if value then return {value,redis.call('PTTL',KEYS[1])} end
if redis.call('SET',KEYS[2],ARGV[1],'NX','PX',30000) then return {'owner',0} end
return {'wait',0}`;
const publish = `
if redis.call('GET',KEYS[2])~=ARGV[1] then return 0 end
if tonumber(ARGV[2])>0 then redis.call('SET',KEYS[1],ARGV[3],'EX',ARGV[2]) end
redis.call('DEL',KEYS[2])
return 1`;

// Sliding one-second window shared by all processes using a map credential.
const permit = `
local t=redis.call('TIME')
local now=t[1]*1000+math.floor(t[2]/1000)
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now-1000)
if redis.call('ZCARD',KEYS[1])>=tonumber(ARGV[1]) then
  return 1001+tonumber(redis.call('ZRANGE',KEYS[1],0,0,'WITHSCORES')[2])-now
end
redis.call('ZADD',KEYS[1],now,ARGV[2])
redis.call('PEXPIRE',KEYS[1],2000)
return 0`;

export function mapRedis(url: string, logger: Logger) {
  const client = new Redis(url, {
    connectTimeout: 1000,
    commandTimeout: 800,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    retryStrategy: (n) => Math.min(n * 500, 15000),
  });
  client.on("error", () => logger.warn("[amap] Redis 不可用，退回本机缓存和限流"));
  return client;
}

export class MapOverloaded extends Error {}

export class MapTraffic {
  private readonly l1 = new Map<string, Entry>();
  private readonly flights = new Map<string, Promise<unknown>>();
  private readonly local: TokenBucket;
  private tail = Promise.resolve();
  private queued = 0;
  readonly stats = {
    l1: 0,
    l2: 0,
    joined: 0,
    loads: 0,
    waits: 0,
    fallbacks: 0,
    attempts: 0,
    limited: 0,
    rejected: 0,
  };

  constructor(
    private clock: Clock,
    private qps: number,
    private options: {
      redis?: Redis;
      disk?: CacheStore;
      capacity?: number;
      enabled?: boolean;
    } = {},
  ) {
    this.local = new TokenBucket(Math.max(1, qps), qps, clock);
  }

  // Serialize permit acquisition per process so a busy worker does not hammer Redis on each wakeup.
  async acquire(credential: string) {
    // Bound the queue of distinct upstream attempts. A slow provider must not build an unlimited backlog.
    if (this.queued >= Math.max(10, this.qps * 10)) {
      this.stats.rejected++;
      throw new MapOverloaded("地图请求排队已达上限");
    }
    this.queued++;
    const next = this.tail.then(async () => {
      const redis = this.options.redis;
      if (redis?.status === "ready") {
        try {
          for (;;) {
            const wait = Number(
              await redis.eval(permit, 1, "easytrip:amap:qps:" + digest(credential), this.qps, randomUUID()),
            );
            if (wait === 0) {
              this.stats.attempts++;
              return;
            }
            this.stats.limited++;
            await this.clock.sleep(wait);
          }
        } catch {
          this.stats.fallbacks++;
        }
      } else if (redis) this.stats.fallbacks++;
      await this.local.acquire();
      this.stats.attempts++;
    });
    this.tail = next.catch(() => {});
    return next.finally(() => {
      this.queued--;
    });
  }

  async read<T>(
    credential: string,
    path: string,
    params: Query,
    load: () => Promise<T | null>,
    source?: Source,
  ): Promise<T | null> {
    if (this.options.enabled === false) {
      source?.("disabled");
      this.stats.loads++;
      return load();
    }
    const key =
      "easytrip:amap:v1:{" +
      digest(JSON.stringify([credential, path, Object.entries(params).sort(([a], [b]) => a.localeCompare(b))])) +
      "}";
    const entry = this.l1.get(key);
    if (entry) {
      this.l1.delete(key);
      if (entry.expires > this.clock.now()) {
        this.l1.set(key, entry);
        source?.("l1");
        this.stats.l1++;
        return entry.value as T;
      }
    }
    const current = this.flights.get(key);
    if (current) {
      source?.("joined");
      this.stats.joined++;
      return current as Promise<T | null>;
    }
    const work = this.fill(key, path, params, load, source);
    this.flights.set(key, work);
    try {
      return await work;
    } finally {
      this.flights.delete(key);
    }
  }

  private remember(key: string, entry: Entry) {
    if (entry.expires <= this.clock.now()) return;
    this.l1.set(key, entry);
    if (this.l1.size > (this.options.capacity ?? 512)) this.l1.delete(this.l1.keys().next().value!);
  }

  private async fill<T>(key: string, path: string, params: Query, load: () => Promise<T | null>, source?: Source) {
    const { redis, disk } = this.options;
    const token = randomUUID();
    let owner = false;
    if (redis?.status === "ready") {
      try {
        const start = this.clock.now();
        let delay = 25;
        while (this.clock.now() - start < 30000) {
          const before = this.clock.now();
          const [reply, ttl] = (await redis.eval(lookup, 2, key, key + ":lease", token)) as [string, number];
          if (reply === "owner") {
            owner = true;
            break;
          }
          if (reply === "wait") {
            this.stats.waits++;
            await this.clock.sleep(delay);
            delay = Math.min(250, delay * 2);
            continue;
          }
          const value = JSON.parse(reply) as T;
          if (ttl > 0 && ttlSeconds(path, params, value)) {
            source?.("l2");
            this.stats.l2++;
            this.remember(key, { value, expires: before + ttl });
            return value;
          }
          break;
        }
      } catch {
        this.stats.fallbacks++;
      }
    } else if (disk) {
      try {
        const hit = await disk.get<Entry>(key);
        if (hit && hit.expires > this.clock.now() && ttlSeconds(path, params, hit.value)) {
          source?.("l2");
          this.stats.l2++;
          this.remember(key, hit);
          return hit.value as T;
        }
      } catch {
        this.stats.fallbacks++;
      }
    }
    let value: T | null = null;
    let ttl = 0;
    try {
      this.stats.loads++;
      source?.("upstream");
      value = await load();
      ttl = ttlSeconds(path, params, value);
      if (ttl) {
        const entry = { value, expires: this.clock.now() + ttl * 1000 };
        if (!owner) this.remember(key, entry);
        if (disk)
          try {
            await disk.set(key, entry, ttl);
          } catch {
            this.stats.fallbacks++;
          }
      }
      return value;
    } finally {
      if (owner && redis) {
        try {
          const before = this.clock.now();
          const committed = await redis.eval(
            publish,
            2,
            key,
            key + ":lease",
            token,
            ttl,
            ttl ? JSON.stringify(value) : "",
          );
          if (committed === 1 && ttl) this.remember(key, { value, expires: before + ttl * 1000 });
        } catch {
          this.stats.fallbacks++;
        }
      }
    }
  }
}
