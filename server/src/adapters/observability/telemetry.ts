import { ROOT_CONTEXT, trace, SpanKind, SpanStatusCode, type Span, type SpanContext } from "@opentelemetry/api";
import { BatchSpanProcessor, TracerProvider, type SpanExporter } from "@opentelemetry/sdk-trace";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { PrometheusExporter } from "@opentelemetry/exporter-prometheus";
import { createServer, type Server } from "node:http";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { SpanObserver, SpanRecord } from "./tracer.ts";
import type { Checkpoint } from "../../application/checkpoint.ts";
import type { MapTraffic } from "../amap/traffic.ts";

const toolNames = new Set([
  "submit_trip_plan",
  "hotel_agent",
  "weather_agent",
  "attraction_agent",
  "search_city_pois",
  "select_city_pois",
]);
const toolLabel = (name: string) => (toolNames.has(name) ? name : "other");
const safeKeys = new Set([
  "cache.source",
  "mode",
  "route",
  "reason",
  "cities",
  "days",
  "status",
  "candidates",
  "tokens",
  "outcome",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "token_total",
  "role",
  "checkpoint.resumes",
  "checkpoint.saved_cities",
  "attempt",
  "issues",
  "repair",
  "is_error",
  "retries",
  "overloaded",
  "failed",
  "messages_before",
  "messages_after",
  "remaining_tokens",
  "evidence_char_budget",
  "ok",
]);
function deserialize(s?: string) {
  const m = s?.match(/^00-([a-f0-9]{32})-([a-f0-9]{16})-(0[01])$/);
  if (!m) return ROOT_CONTEXT;
  const remote: SpanContext = { traceId: m[1]!, spanId: m[2]!, traceFlags: Number(m[3]), isRemote: true };
  return trace.isSpanContextValid(remote) ? trace.setSpanContext(ROOT_CONTEXT, remote) : ROOT_CONTEXT;
}

type Settings = {
  role: string;
  endpoint?: string;
  port?: number;
  host?: string;
  exporter?: SpanExporter;
  traffic?: MapTraffic;
};
export function configuredTelemetry(role: string, traffic: MapTraffic) {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  const port = process.env.TRIP_METRICS_PORT;
  if (!endpoint && !port) return undefined;
  if (port && (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535))
    throw Error("TRIP_METRICS_PORT 无效");
  return new Telemetry({
    role,
    traffic,
    endpoint,
    port: port ? Number(port) : undefined,
    host: process.env.TRIP_METRICS_HOST,
  });
}

// Each app owns its providers. No process-global registration or request payload capture.
export class Telemetry {
  private readonly requests = new WeakMap<FastifyRequest, Span>();
  private readonly provider: TracerProvider;
  private readonly meters: MeterProvider;
  private readonly tracer;
  private readonly prom?: PrometheusExporter;
  private server?: Server;
  private readonly duration;
  private readonly http;
  private readonly tokens;
  private readonly queueWait;
  private readonly repairs;
  private readonly active;
  private readonly resumed;
  private readonly routes;
  private readonly toolCalls;

  constructor(private settings: Settings) {
    const resource = resourceFromAttributes({ "service.name": "easytrip-" + settings.role });
    const exporter =
      settings.exporter ??
      (settings.endpoint ? new OTLPTraceExporter({ url: settings.endpoint, timeoutMillis: 3000 }) : undefined);
    this.provider = new TracerProvider({
      resource,
      spanProcessors: exporter ? [new BatchSpanProcessor({ exporter, scheduledDelayMillis: 1000 })] : [],
    });
    this.tracer = this.provider.getTracer("easytrip");
    if (settings.port !== undefined)
      this.prom = new PrometheusExporter({ preventServerStart: true, withoutScopeInfo: true });
    this.meters = new MeterProvider({ resource, readers: this.prom ? [this.prom] : [] });
    const m = this.meters.getMeter("easytrip");
    const histogram = (name: string) =>
      m.createHistogram(name, {
        advice: {
          explicitBucketBoundaries: [
            1, 5, 10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000, 300000,
          ],
        },
      });
    this.http = histogram("easytrip_http_ms");
    this.duration = histogram("easytrip_stage_ms");
    this.queueWait = histogram("easytrip_queue_wait_ms");
    this.active = m.createUpDownCounter("easytrip_active_tasks");
    this.tokens = m.createCounter("easytrip_tokens");
    this.repairs = m.createCounter("easytrip_repairs");
    this.resumed = m.createCounter("easytrip_resumes");
    this.routes = m.createCounter("easytrip_routes");
    this.toolCalls = m.createCounter("easytrip_tools");
    if (settings.traffic)
      m.createObservableCounter("easytrip_map").addCallback((result) => {
        for (const [event, count] of Object.entries(settings.traffic!.stats)) result.observe(count, { event });
      });
  }

  async listen() {
    if (!this.prom) return;
    this.server = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/metrics") return this.prom!.getMetricsRequestHandler(req, res);
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.settings.port, this.settings.host || "127.0.0.1", resolve);
    });
    const address = this.server.address();
    return typeof address === "object" ? address?.port : undefined;
  }

  attach(app: FastifyInstance) {
    app.addHook("onRequest", async (request, reply) => {
      const route = request.routeOptions.url;
      if (!route?.startsWith("/api/")) return;
      const span = this.tracer.startSpan(request.method + " " + route, {
        kind: SpanKind.SERVER,
        attributes: { "http.route": route },
      });
      this.requests.set(request, span);
      reply.header("x-trace-id", span.spanContext().traceId);
    });
    app.addHook("onResponse", async (req, reply) => {
      const span = this.requests.get(req);
      if (!span) return;
      this.requests.delete(req);
      this.http.record(reply.elapsedTime, {
        route: req.routeOptions.url!,
        method: req.method,
        code: Math.floor(reply.statusCode / 100) + "xx",
      });
      span.setAttribute("http.response.status_code", reply.statusCode);
      if (reply.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
    });
  }
  parent(req: FastifyRequest) {
    const c = this.requests.get(req)?.spanContext();
    return c ? "00-" + c.traceId + "-" + c.spanId + "-0" + (c.traceFlags & 1) : undefined;
  }
  submitted(req: FastifyRequest, id: string) {
    this.requests.get(req)?.setAttribute("task.id", id);
  }

  observer(taskId: string, state?: Checkpoint): SpanObserver {
    const spans = new Map<string, Span>();
    let root = deserialize(state?.traceparent);
    if (this.settings.role === "worker" && state && !state.resumes) {
      const now = Date.now(),
        start = Math.min(now, state.created);
      this.queueWait.record(now - start);
      const wait = this.tracer.startSpan(
        "queue.wait",
        { kind: SpanKind.CONSUMER, startTime: start, attributes: { "task.id": taskId } },
        root,
      );
      wait.end(now);
      root = trace.setSpan(root, wait);
    }
    return {
      begin: (id, name, parent, start) => {
        const ancestor = parent ? spans.get(parent) : undefined;
        const label = name.startsWith("tool.") ? "tool." + toolLabel(name.slice(5)) : name;
        const span = this.tracer.startSpan(
          label,
          { startTime: start },
          ancestor ? trace.setSpan(ROOT_CONTEXT, ancestor) : root,
        );
        if (name === "agent.retry_day") span.setAttribute("task.id", taskId);
        if (name === "task.execute") {
          span.setAttribute("task.id", taskId);
          this.active.add(1);
          if (state?.resumes) this.resumed.add(1);
        }
        spans.set(id, span);
      },
      finish: (record) => {
        const span = spans.get(record.span_id);
        if (!span) return;
        record.trace_id = span.spanContext().traceId;
        spans.delete(record.span_id);
        const a = record.attrs;
        for (const [key, value] of Object.entries(a)) if (safeKeys.has(key)) span.setAttribute(key, value);
        const failed =
          (record.name === "agent.research" && ["timeout", "unavailable", "budget"].includes(String(a.status))) ||
          record.status === "error" ||
          a.failed === true ||
          a.is_error === true ||
          a.outcome === "failed" ||
          a.overloaded === true ||
          a.business_error !== undefined;
        if (failed) span.setStatus({ code: SpanStatusCode.ERROR });
        span.end(record.end);
        this.observe(record, failed);
      },
    };
  }
  private observe(record: SpanRecord, failed: boolean) {
    const { name, attrs: a } = record;
    const stage = name.startsWith("tool.") ? "tool" : name.startsWith("amap/") ? "amap" : name;
    const outcome = failed ? "error" : String(a.outcome ?? "ok");
    this.duration.record(Math.max(0, record.duration_ms), { stage, outcome });
    if (stage === "task.execute") this.active.add(-1);
    if (stage === "agent.route") this.routes.add(1, { route: a.route === "multi" ? "multi" : "single" });
    if (stage === "tool") this.toolCalls.add(1, { tool: toolLabel(name.slice(5)), outcome });
    if (stage === "plan.verify" && Number(a.attempt) > 1)
      this.repairs.add(1, { scope: a.repair === "day" ? "day" : "full", outcome });
    if (stage === "llm.turn") {
      for (const field of ["input_tokens", "cache_read_tokens", "output_tokens"]) {
        this.tokens.add(Number(a[field] ?? 0), {
          kind: field,
          role: a.role === "research" ? "research" : "planner",
        });
      }
    }
  }

  flush() {
    return this.provider.forceFlush();
  }
  async close() {
    if (this.server?.listening) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    await Promise.all([this.provider.shutdown(), this.meters.shutdown()]);
  }
}
