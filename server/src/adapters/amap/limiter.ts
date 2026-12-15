/**
 * 令牌桶限速器：保证对外部 API（高德）的请求速率不超过上限。
 * 纯逻辑、可注入时钟，便于单测。
 */

import type { Clock } from "../../ports/index.ts";

export class TokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
    private readonly clock: Clock,
  ) {
    this.tokens = capacity;
    this.lastRefill = clock.now();
  }

  private refill(): void {
    const now = this.clock.now();
    const elapsedSeconds = (now - this.lastRefill) / 1000;
    if (elapsedSeconds <= 0) return;
    this.tokens = Math.min(this.capacity, this.tokens + elapsedSeconds * this.refillPerSecond);
    this.lastRefill = now;
  }

  /** 尝试立即取一个令牌。 */
  tryAcquire(): boolean {
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }

  /** 阻塞直到取到令牌。 */
  async acquire(): Promise<void> {
    while (!this.tryAcquire()) {
      this.refill();
      const missing = 1 - this.tokens;
      const waitMs = Math.max(10, Math.ceil((missing / this.refillPerSecond) * 1000));
      await this.clock.sleep(waitMs);
    }
  }
}
