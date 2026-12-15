import { describe, expect, it } from "vitest";
import { TokenBucket } from "../../src/adapters/amap/limiter.ts";
import { CircuitBreaker } from "../../src/adapters/amap/circuit-breaker.ts";
import type { Clock } from "../../src/ports/index.ts";

/** 可控时钟：sleep 只推进时间，不真正等待。 */
class FakeClock implements Clock {
  constructor(private time = 0) {}
  now(): number {
    return this.time;
  }
  async sleep(ms: number): Promise<void> {
    this.time += ms;
  }
  advance(ms: number): void {
    this.time += ms;
  }
}

describe("TokenBucket", () => {
  it("容量内立即通过，超出后等待补充", async () => {
    const clock = new FakeClock();
    const bucket = new TokenBucket(2, 1, clock);
    expect(bucket.tryAcquire()).toBe(true);
    expect(bucket.tryAcquire()).toBe(true);
    expect(bucket.tryAcquire()).toBe(false);
    await bucket.acquire(); // 等待 1 秒补充
    expect(clock.now()).toBeGreaterThanOrEqual(1000);
  });
});

describe("CircuitBreaker", () => {
  it("连续失败后打开，冷却后半开", () => {
    const clock = new FakeClock();
    const breaker = new CircuitBreaker(clock, { failureThreshold: 2, cooldownMs: 1000, name: "test" });
    breaker.onFailure();
    expect(breaker.canRequest()).toBe(true);
    breaker.onFailure();
    expect(breaker.canRequest()).toBe(false);

    clock.advance(1000);
    expect(breaker.getState()).toBe("half-open");
    expect(breaker.canRequest()).toBe(true);

    breaker.onSuccess();
    expect(breaker.getState()).toBe("closed");
  });
});
