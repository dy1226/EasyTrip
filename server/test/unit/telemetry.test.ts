import { expect, it, vi } from "vitest";
import Fastify from "fastify";
import { createServer } from "node:http";
import { Telemetry } from "../../src/adapters/observability/telemetry.ts";
import { createTracer, type SpanRecord } from "../../src/adapters/observability/tracer.ts";
import { SystemClock } from "../../src/adapters/system.ts";
import { AmapRestClient } from "../../src/adapters/amap/amap-rest.ts";
import { createLogger } from "../../src/adapters/system.ts";
import { loadConfig } from "../../src/config/index.ts";
import { runWithTracer } from "../../src/adapters/observability/context.ts";
import { MapTraffic } from "../../src/adapters/amap/traffic.ts";
import { initialState } from "../../src/application/checkpoint.ts";
import { normalizeTripRequest } from "../../src/contracts/index.ts";

it("OTLP HTTP → checkpoint → worker，指标可抓取且不带用户内容", async () => {
  const spans: any[] = [];
  const receiver = createServer((req, res) => {
    let text = "";
    req.on("data", (buf) => (text += buf));
    req.on("end", () => {
      for (const resource of JSON.parse(text).resourceSpans)
        for (const scope of resource.scopeSpans) spans.push(...scope.spans);
      res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  const address = receiver.address();
  if (!address || typeof address === "string") throw Error("missing listener");
  const endpoint = "http://127.0.0.1:" + address.port + "/v1/traces";
  const clock = new SystemClock(),
    traffic = new MapTraffic(clock, 3);
  const api = new Telemetry({ role: "api", endpoint, port: 0 });
  const worker = new Telemetry({ role: "worker", endpoint, port: 0, traffic });
  const app = Fastify();
  const state = initialState(
    "task-a",
    normalizeTripRequest({
      city: "苏州",
      travel_days: 1,
      start_date: "2026-11-01",
      end_date: "2026-11-01",
      transportation: "步行",
      accommodation: "酒店",
    }),
  );
  api.attach(app);
  app.post("/api/trip/plan", async (req) => {
    state.traceparent = api.parent(req);
    api.submitted(req, "task-a");
    return { ok: true };
  });
  const records: SpanRecord[] = [];
  let traceId: string | undefined;
  try {
    const apiPort = await api.listen(),
      workerPort = await worker.listen();
    const resp = await app.inject({ method: "POST", url: "/api/trip/plan?secret=private-name" });
    traceId = String(resp.headers["x-trace-id"]);
    expect(traceId).toMatch(/^[a-f0-9]{32}$/);
    const tracer = createTracer({
      clock,
      observer: worker.observer("task-a", JSON.parse(JSON.stringify(state))),
      sink: (r) => records.push(r),
    });
    const task = tracer.startSpan("task.execute", undefined, { user_id: "private-name" });
    const agent = tracer.startSpan("agent.run", task);
    await tracer.withSpan(agent, async () => {
      tracer.startSpan("agent.route", agent, { route: "multi" }).end();
      tracer
        .startSpan("llm.turn", agent, { role: "planner", input_tokens: 18, output_tokens: 5 }, Date.now() - 50)
        .end();
      tracer.startSpan("plan.verify", agent, { attempt: 2, repair: "day", is_error: true }).end();
      tracer.startSpan("tool.private-name", agent, { is_error: true }).end();
      const map = new AmapRestClient(
        loadConfig({ VITE_AMAP_WEB_KEY: "private-name" }),
        clock,
        createLogger("error"),
        traffic,
      );
      const mock = vi.fn(async () => Response.json({ status: "1", pois: [] }));
      vi.stubGlobal("fetch", mock);
      try {
        await runWithTracer(tracer, async () => {
          await map.findPois("private-name", "private-name");
          await map.findPois("private-name", "private-name");
        });
        expect(mock).toHaveBeenCalledTimes(1);
        expect(records.filter((r) => r.name === "map.lookup").map((r) => r.attrs["cache.source"])).toEqual([
          "upstream",
          "l1",
        ]);
      } finally {
        vi.unstubAllGlobals();
      }
    });
    task.end({ outcome: "completed" });
    const metrics = await (await fetch("http://127.0.0.1:" + workerPort + "/metrics")).text();
    const http = await (await fetch("http://127.0.0.1:" + apiPort + "/metrics")).text();
    expect(http).toContain("easytrip_http_ms_count");
    expect(metrics).toContain("easytrip_queue_wait_ms_count");
    expect(metrics).toMatch(/easytrip_tokens_total\{[^}]*input_tokens[^}]*\} 18/);
    expect(metrics).toMatch(/easytrip_map_total\{[^}]*attempts[^}]*\} 1/);
    expect(metrics).toContain("easytrip_repairs_total");
    expect(metrics + http).not.toMatch(/private-name|task-a/);
    expect(records.every((r) => r.trace_id === traceId)).toBe(true);
  } finally {
    await app.close();
    await Promise.all([api.close(), worker.close()]);
    receiver.close();
  }
  const get = (name: string) => spans.find((s) => s.name === name);
  expect(get("queue.wait").parentSpanId).toBe(get("POST /api/trip/plan").spanId);
  expect(get("task.execute").parentSpanId).toBe(get("queue.wait").spanId);
  expect(get("agent.run").parentSpanId).toBe(get("task.execute").spanId);
  expect(get("plan.verify").status.code).toBe(2);
  expect(get("amap/v3/place/text").parentSpanId).toBe(get("map.lookup").spanId);
  expect(spans.every((s) => s.traceId === traceId)).toBe(true);
  expect(JSON.stringify(spans)).not.toContain("private-name");
});

it("并行作用域分别保留父节点", async () => {
  const records: SpanRecord[] = [];
  const tracer = createTracer({ clock: new SystemClock(), sink: (r) => records.push(r) });
  const a = tracer.startSpan("a"),
    b = tracer.startSpan("b");
  await Promise.all(
    [a, b].map((parent) =>
      tracer.withSpan(parent, async () => {
        await Promise.resolve();
        tracer.startSpan("child-" + parent.name).end();
      }),
    ),
  );
  expect(records.find((r) => r.name === "child-a")?.parent_id).toBe(a.spanId);
  expect(records.find((r) => r.name === "child-b")?.parent_id).toBe(b.spanId);
});
