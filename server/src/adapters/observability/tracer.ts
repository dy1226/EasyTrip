/**
 * 轻量 span 追踪：不引入 OpenTelemetry，只保留排查 agent 时真正需要的字段。
 *
 * 设计：
 *  - span 是树形结构：span_id / parent_id / name / start / end / duration_ms / attrs；
 *  - sink 可插拔：默认写 data/traces/{taskId}.jsonl，测试里写内存数组；
 *  - 时钟可注入，测试不需要真的等待；
 *  - 并发工具调用时不要依赖 currentSpan 推断父子关系，显式传 parent 更可靠。
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Clock, Logger, Span, Tracer } from "../../ports/index.ts";

type Attrs = Record<string, string | number | boolean>;

export interface SpanRecord {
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
  ) {
    this.startedAt = clock.now();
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

export function createTracer(options: { clock: Clock; sink?: SpanSink; logger?: Logger }): Tracer {
  const sink = options.sink ?? (() => {});
  const stack: JsonlSpan[] = [];
  let counter = 0;

  return {
    startSpan(name, parent, attributes = {}) {
      counter += 1;
      // 显式 parent 优先；否则挂到当前栈顶（顺序调用时足够准确）。
      const parentId = parent?.spanId ?? stack[stack.length - 1]?.spanId;
      return new JsonlSpan(`s${counter}`, parentId, name, options.clock, attributes, sink);
    },

    currentSpan() {
      return stack[stack.length - 1];
    },

    async withSpan<T>(span: Span, fn: () => Promise<T> | T): Promise<T> {
      const jsonlSpan = span as JsonlSpan;
      stack.push(jsonlSpan);
      try {
        const result = await fn();
        return result;
      } catch (error) {
        jsonlSpan.fail(error);
        throw error;
      } finally {
        stack.pop();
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
