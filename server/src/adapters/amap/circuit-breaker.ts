/**
 * 熔断器：连续失败后快速失败，半开状态探测恢复。
 * 旧版 map_dispatcher 只有一个布尔标记（Google 失败一次就永久短路），
 * 这里改成带状态与冷却期的标准实现。
 */

import type { Clock } from "../../ports/index.ts";

export type CircuitState = "closed" | "open" | "half-open";

export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  private state: CircuitState = "closed";

  constructor(
    private readonly clock: Clock,
    private readonly options: { failureThreshold: number; cooldownMs: number; name: string },
  ) {}

  getState(): CircuitState {
    if (this.state === "open" && this.clock.now() - this.openedAt >= this.options.cooldownMs) {
      this.state = "half-open";
      this.failures = 0;
    }
    return this.state;
  }

  canRequest(): boolean {
    return this.getState() !== "open";
  }

  onSuccess(): void {
    this.failures = 0;
    this.state = "closed";
  }

  onFailure(): void {
    this.failures += 1;
    if (this.failures >= this.options.failureThreshold) {
      this.state = "open";
      this.openedAt = this.clock.now();
      console.warn(`[circuit:${this.options.name}] 已打开熔断，${this.options.cooldownMs}ms 后探测`);
    }
  }

  reset(): void {
    this.failures = 0;
    this.state = "closed";
  }
}
