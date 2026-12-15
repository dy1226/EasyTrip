import { describe, expect, it } from "vitest";
import { backoffDelay, withRetry } from "../../src/adapters/amap/retry.ts";
import { AmapRestClient } from "../../src/adapters/amap/amap-rest.ts";
import { loadConfig } from "../../src/config/index.ts";
import type { Clock, Logger } from "../../src/ports/index.ts";

/**
 * 重试测试：用假时钟验证退避时间，用 mock fetch 验证
 * "只重试可恢复的错误、业务失败不重试且不触发熔断"。
 */

class FakeClock implements Clock {
  time = 0;
  now(): number {
    return this.time;
  }
  async sleep(ms: number): Promise<void> {
    this.time += ms;
  }
}

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
/** 假时钟：sleep 推进时间，令牌桶因此能补充令牌。 */
const clock = new FakeClock();

describe("withRetry", () => {
  it("退避按指数增长并加抖动", () => {
    expect(backoffDelay(0, 100, 0, () => 0)).toBe(100);
    expect(backoffDelay(1, 100, 0, () => 0)).toBe(200);
    expect(backoffDelay(2, 100, 0, () => 0)).toBe(400);
    expect(backoffDelay(0, 100, 50, () => 0.5)).toBe(125);
  });

  it("失败两次后成功，共尝试三次且总等待 100+200=300ms", async () => {
    const fake = new FakeClock();
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw new Error(`fail ${calls}`);
        return "ok";
      },
      { attempts: 3, baseMs: 100, clock: fake, random: () => 0 },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
    expect(fake.time).toBe(300);
  });

  it("不可重试的错误立即抛出", async () => {
    const fake = new FakeClock();
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls += 1;
          throw Object.assign(new Error("bad request"), { retryable: false });
        },
        { attempts: 3, baseMs: 100, clock: fake, isRetryable: (e) => (e as { retryable?: boolean }).retryable !== false },
      ),
    ).rejects.toThrow("bad request");
    expect(calls).toBe(1);
    expect(fake.time).toBe(0);
  });

  it("耗尽尝试次数后抛出最后一次错误", async () => {
    const fake = new FakeClock();
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls += 1;
          throw new Error(`fail ${calls}`);
        },
        { attempts: 2, baseMs: 10, clock: fake, random: () => 0 },
      ),
    ).rejects.toThrow("fail 2");
    expect(calls).toBe(2);
    expect(fake.time).toBe(10);
  });
});

describe("AmapRestClient 重试策略", () => {
  const config = (overrides: Record<string, string> = {}) =>
    loadConfig({ DATA_DIR: process.env.TEMP ?? ".", VITE_AMAP_WEB_KEY: "test-key", ...overrides });

  function mockFetchSequence(responses: Array<{ status: number; body: unknown }>) {
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      const next = responses[Math.min(calls.length - 1, responses.length - 1)]!;
      return new Response(JSON.stringify(next.body), {
        status: next.status,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    return calls;
  }

  it("5xx 后重试并最终成功", async () => {
    const calls = mockFetchSequence([
      { status: 500, body: {} },
      { status: 500, body: {} },
      { status: 200, body: { status: "1", geocodes: [{ location: "120.1,30.2" }] } },
    ]);
    const client = new AmapRestClient(config({ AMAP_RETRY_ATTEMPTS: "3" }), clock, logger);
    const result = await client.geocode("西湖", "杭州");
    expect(result).toEqual({ longitude: 120.1, latitude: 30.2 });
    expect(calls).toHaveLength(3);
  });

  it("400 不重试", async () => {
    const calls = mockFetchSequence([{ status: 400, body: {} }]);
    const client = new AmapRestClient(config({ AMAP_RETRY_ATTEMPTS: "3" }), clock, logger);
    expect(await client.geocode("西湖", "杭州")).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("业务失败（status=0）不重试，且不打开熔断", async () => {
    const calls = mockFetchSequence([{ status: 200, body: { status: "0", info: "INVALID_USER_KEY" } }]);
    const client = new AmapRestClient(config({ AMAP_RETRY_ATTEMPTS: "3" }), clock, logger);
    for (let i = 0; i < 6; i += 1) await client.geocode("西湖", "杭州");
    // 每次只请求一次：6 次调用 = 6 次请求，没有重试。
    expect(calls).toHaveLength(6);
  });

  it("网络错误重试后仍失败则返回 null", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    const client = new AmapRestClient(config({ AMAP_RETRY_ATTEMPTS: "2" }), clock, logger);
    expect(await client.getWeather("杭州")).toBe("高德天气无数据: 杭州");
    expect(calls).toBe(2);
  });
});
