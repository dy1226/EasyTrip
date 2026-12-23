/**
 * 任务级 span 追踪，可同时输出本地 JSONL 和 OpenTelemetry。
 *
 * 设计：
 *  - span 是树形结构：span_id / parent_id / name / start / end / duration_ms / attrs；
 *  - sink 可插拔：默认写 data/traces/{taskId}.jsonl，测试里写内存数组；
 *  - 时钟可注入，测试不需要真的等待；
 *  - 并发工具调用时不要依赖 currentSpan 推断父子关系，显式传 parent 更可靠。
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Clock, Logger, Span, Tracer } from "../../ports/index.ts";

type Attrs = Record<string, string | number | boolean>;

export interface SpanRecord {
  trace_id?: string;
  span_id: string;
  parent_id?: string;
  name: string;
  start: number;
  end: number;
  duration_ms: number;
  attrs: Attrs;
  status: "ok" | "error";
  error?: string;
}

export type SpanSink = (record: SpanRecord) => void;

class JsonlSpan implements Span {
  private readonly attrs: Attrs = {};
  private readonly startedAt: number;
  private ended = false;
  private status: "ok" | "error" = "ok";
  private errorMessage?: string;

  constructor(
    readonly spanId: string,
    readonly parentId: string | undefined,
    readonly name: string,
    private readonly clock: Clock,
    initial: Attrs,
    private readonly sink: SpanSink,
    start: number,
  ) {
    this.startedAt = start;
    Object.assign(this.attrs, initial);
  }

  setAttribute(key: string, value: string | number | boolean): void {
    this.attrs[key] = value;
  }

  fail(error: unknown): void {
    this.status = "error";
    this.errorMessage = (error as Error)?.message ?? String(error);
  }

  end(attributes?: Attrs): void {
    if (this.ended) return;
    this.ended = true;
    Object.assign(this.attrs, attributes ?? {});
    const end = this.clock.now();
    this.sink({
      span_id: this.spanId,
      parent_id: this.parentId,
      name: this.name,
      start: this.startedAt,
      end,
      duration_ms: end - this.startedAt,
      attrs: this.attrs,
      status: this.status,
      error: this.errorMessage,
    });
  }
}

export interface SpanObserver {
  begin(id: string, name: string, parent: string | undefined, start: number): void;
  finish(record: SpanRecord): void;
}

export function createTracer(options: {
  clock: Clock;
  sink?: SpanSink;
  logger?: Logger;
  observer?: SpanObserver;
}): Tracer {
  const sink = options.sink ?? (() => {});
  const scope = new AsyncLocalStorage<JsonlSpan>();
  let counter = 0;

  return {
    startSpan(name, parent, attributes = {}, start = options.clock.now()) {
      counter += 1;
      const parentId = parent?.spanId ?? scope.getStore()?.spanId;
      const id = "s" + counter;
      options.observer?.begin(id, name, parentId, start);
      return new JsonlSpan(
        id,
        parentId,
        name,
        options.clock,
        attributes,
        (record) => {
          options.observer?.finish(record);
          sink(record);
        },
        start,
      );
    },

    inScope(span, fn) {
      return scope.run(span as JsonlSpan, fn);
    },
    currentSpan() {
      return scope.getStore();
    },

    async withSpan<T>(span: Span, fn: () => Promise<T> | T): Promise<T> {
      const jsonlSpan = span as JsonlSpan;

      try {
        const result = await scope.run(jsonlSpan, fn);
        return result;
      } catch (error) {
        jsonlSpan.fail(error);
        throw error;
      } finally {
        jsonlSpan.end();
      }
    },
  };
}

/** 把 span 记录追加到 data/traces/{taskId}.jsonl。 */
export function createJsonlSink(filePath: string): SpanSink {
  mkdirSync(dirname(filePath), { recursive: true });
  return (record) => {
    appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
  };
}

/** 不记录任何内容的空 tracer：给不需要追踪的调用方（如测试）用。 */
export function createNoopTracer(clock: Clock): Tracer {
  return createTracer({ clock });
}
