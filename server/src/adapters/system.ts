import pino from "pino";
import type { Clock, Logger } from "../ports/index.ts";

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }
  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export function createLogger(level: string): Logger {
  const base = pino({ level });
  const wrap =
    (method: "debug" | "info" | "warn" | "error") =>
    (msg: string, extra?: Record<string, unknown>): void => {
      if (extra) base[method](extra, msg);
      else base[method](msg);
    };
  return {
    debug: wrap("debug"),
    info: wrap("info"),
    warn: wrap("warn"),
    error: wrap("error"),
  };
}
