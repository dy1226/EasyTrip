/**
 * 带策略的重试：指数退避 + 抖动，可注入时钟与"是否可重试"判定。
 *
 * 三个原则（也是面试常问的点）：
 *  - 只重试幂等且可恢复的错误（网络错误、超时、5xx、429），不重试 4xx 与业务失败；
 *  - 退避必须指数增长，并加抖动，避免大量请求同时重试造成惊群；
 *  - 最后一次失败原样抛出，由调用方决定如何降级。
 */

import type { Clock } from "../../ports/index.ts";

export interface RetryOptions {
  /** 总尝试次数（含第一次）。<= 1 表示不重试。 */
  attempts: number;
  /** 首次退避时间（毫秒），之后每次翻倍。 */
  baseMs: number;
  /** 抖动上限（毫秒）：每次等待额外加 [0, jitter) 的随机量。 */
  jitterMs?: number;
  /** 判定错误是否值得重试；缺省一律重试。 */
  isRetryable?: (error: unknown) => boolean;
  clock: Clock;
  /** 每次重试前回调（用于日志、span 属性、计数）。 */
  onRetry?: (info: { attempt: number; error: unknown; delayMs: number }) => void;
  /** 抖动随机源，测试可注入确定性实现。 */
  random?: () => number;
}

/** 第 attempt 次（从 0 开始）失败后的等待时间。 */
export function backoffDelay(attempt: number, baseMs: number, jitterMs = 0, random: () => number = Math.random): number {
  const exponential = baseMs * 2 ** attempt;
  return exponential + Math.round(random() * jitterMs);
}

export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  const attempts = Math.max(1, options.attempts);
  const random = options.random ?? Math.random;
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const retryable = options.isRetryable ? options.isRetryable(error) : true;
      const isLast = attempt === attempts - 1;
      if (!retryable || isLast) break;
      const delayMs = backoffDelay(attempt, options.baseMs, options.jitterMs ?? 0, random);
      options.onRetry?.({ attempt: attempt + 1, error, delayMs });
      await options.clock.sleep(delayMs);
    }
  }

  throw lastError;
}
