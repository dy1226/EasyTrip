import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJsonlSink, createTracer, type SpanRecord } from "../../src/adapters/observability/tracer.ts";
import { currentTracer, runWithTracer } from "../../src/adapters/observability/context.ts";
import type { Clock } from "../../src/ports/index.ts";

/** 可控时钟：只推进时间，不真的等待。 */
class FakeClock implements Clock {
  time = 0;
  now(): number {
    return this.time;
  }
  async sleep(ms: number): Promise<void> {
    this.time += ms;
  }
}

function setup() {
  const clock = new FakeClock();
  const records: SpanRecord[] = [];
  const tracer = createTracer({ clock, sink: (record) => records.push(record) });
  return { clock, records, tracer };
}

describe("Tracer", () => {
  it("记录 span 的名称、耗时与属性", () => {
    const { clock, records, tracer } = setup();
    const span = tracer.startSpan("agent.run", undefined, { task_id: "t1" });
    clock.time += 120;
    span.setAttribute("tokens", 42);
    span.end({ ok: true });

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ name: "agent.run", duration_ms: 120, attrs: { task_id: "t1", tokens: 42, ok: true } });
  });

  it("显式父 span 决定 parent_id", () => {
    const { records, tracer } = setup();
    const parent = tracer.startSpan("task.execute");
    const child = tracer.startSpan("llm.turn", parent);
    const grandchild = tracer.startSpan("tool.attraction_agent", child);
    grandchild.end();
    child.end();
    parent.end();

    const byName = Object.fromEntries(records.map((r) => [r.name, r]));
    expect(byName["llm.turn"]!.parent_id).toBe(byName["task.execute"]!.span_id);
    expect(byName["tool.attraction_agent"]!.parent_id).toBe(byName["llm.turn"]!.span_id);
  });

  it("withSpan：成功时自动结束，失败时标记 error 并继续抛出", async () => {
    const { clock, records, tracer } = setup();
    const ok = tracer.startSpan("ok");
    await tracer.withSpan(ok, async () => {
      clock.time += 10;
    });
    expect(records[0]).toMatchObject({ name: "ok", status: "ok", duration_ms: 10 });

    const bad = tracer.startSpan("bad");
    await expect(tracer.withSpan(bad, async () => {
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect(records[1]).toMatchObject({ name: "bad", status: "error", error: "boom" });
  });

  it("end 幂等：重复调用只写一条记录", () => {
    const { records, tracer } = setup();
    const span = tracer.startSpan("once");
    span.end();
    span.end();
    expect(records).toHaveLength(1);
  });
});

describe("追踪上下文（AsyncLocalStorage）", () => {
  it("嵌套异步调用里能拿到当前任务的 tracer", async () => {
    const { tracer } = setup();
    const seen = await runWithTracer(tracer, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return currentTracer();
    });
    expect(seen).toBe(tracer);
    expect(currentTracer()).toBeUndefined();
  });

  it("并发任务互不串台", async () => {
    const first = setup();
    const second = setup();
    const [a, b] = await Promise.all([
      runWithTracer(first.tracer, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return currentTracer();
      }),
      runWithTracer(second.tracer, async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return currentTracer();
      }),
    ]);
    expect(a).toBe(first.tracer);
    expect(b).toBe(second.tracer);
  });
});

describe("JSONL sink", () => {
  it("把 span 记录逐行追加到文件", () => {
    const path = join(mkdtempSync(join(tmpdir(), "easytrip-trace-")), "traces", "t1.jsonl");
    const clock = new FakeClock();
    const tracer = createTracer({ clock, sink: createJsonlSink(path) });
    tracer.startSpan("a").end();
    tracer.startSpan("b").end();
    const lines = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as SpanRecord);
    expect(lines.map((line) => line.name)).toEqual(["a", "b"]);
  });
});
