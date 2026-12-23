import { decideRoute, type AgentMode } from "./agent-route.ts";
import { currentTracer } from "../adapters/observability/context.ts";
import { normalizeTripRequest } from "../contracts/index.ts";
import type { AgentRunner, AgentRunnerOptions, AgentRunResult, Poi } from "../ports/index.ts";

export interface CityResearch {
  city: string;
  days: number;
  candidates: Poi[];
  status: "ready" | "insufficient" | "timeout" | "unavailable" | "budget";
}

export interface ResearchInput {
  city: string;
  days: number;
  preferences: string[];
  requirements: string;
  signal: AbortSignal;
  onTurn: NonNullable<AgentRunnerOptions["onTurn"]>;
}

export type Researcher = (input: ResearchInput) => Promise<Poi[]>;

/** 研究只共享结构化结果。规划会话不接收研究会话的消息或工具历史。 */
export class TripSupervisor implements AgentRunner {
  constructor(private planner: AgentRunner, private research: Researcher,
    private limits: { mode?: AgentMode; timeoutMs: number; tokenBudget: number; concurrency: number }) {}

  async run(options: AgentRunnerOptions): Promise<AgentRunResult> {
    options.signal?.throwIfAborted();
    const request = normalizeTripRequest(options.request);
    const mode = this.limits.mode ?? "auto";
    const { route, reason, explanation, cities, perCity } = decideRoute(request, this.limits.tokenBudget, mode);
    currentTracer()?.startSpan("agent.route", options.span, {
      mode, route, reason, cities: cities.size, days: request.travel_days, research_tokens_per_city: perCity,
    }).end();
    const activity = { id: crypto.randomUUID(), tool: "agent_route", at: Date.now() };
    options.onActivity?.({ ...activity, phase: "start", label: "选择规划方式" });
    options.onActivity?.({
      ...activity, phase: "end", label: (route === "multi" ? "多 Agent 并行研究" : "单 Agent 直接规划") + " · " + explanation,
      summary: explanation, duration_ms: 0,
    });
    const budget = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, budget.signal]) : budget.signal;
    const usage = { inputTokens: 0, outputTokens: 0, ...options.priorUsage };
    if (usage.inputTokens + usage.outputTokens >= this.limits.tokenBudget)
      throw Error("规划任务 Token 预算耗尽");
    const account: NonNullable<AgentRunnerOptions["onUsage"]> = delta => {
      usage.inputTokens += delta.inputTokens;
      usage.outputTokens += delta.outputTokens;
      options.onUsage?.(delta);
      if (usage.inputTokens + usage.outputTokens >= this.limits.tokenBudget)
        budget.abort(new Error("规划任务 Token 预算耗尽"));
    };
    const briefs: CityResearch[] = route === "single" ? [] : [...cities].map(([city, days]) => ({
      city, days, status: "unavailable", candidates: [],
    }));
    const queue = briefs.filter(item => {
      const saved = options.completedCities?.find(c => c.city === item.city && c.days === item.days && c.status === "ready");
      if (!saved) return true;
      Object.assign(item, structuredClone(saved));
      options.onActivity?.({ id: crypto.randomUUID(), tool: "checkpoint_resume", at: Date.now(),
        phase: "end", label: item.city + " · 复用已保存的研究结果", summary: "ready" });
      return false;
    });
    const worker = async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        signal.throwIfAborted();
        const { city, days } = item;
        const id = crypto.randomUUID(), start = Date.now();
        const tracer=currentTracer();
        const span = tracer?.startSpan("agent.research", options.span, { city, days });
        const activity = { id, tool: "research_city", label: `研究${city}景点` };
        options.onActivity?.({ ...activity, phase: "start", at: start });
        const cap = new AbortController();
        const timeout = AbortSignal.timeout(this.limits.timeoutMs);
        const child = AbortSignal.any([signal, cap.signal, timeout]);
        let used = 0;
        let closed = false;
        let stop!: () => void;
        try {
          const interrupted = new Promise<never>((_, reject) => {
            stop = () => reject(child.reason);
            child.addEventListener("abort", stop, { once: true });
          });
          const collect=()=>this.research({
            city, days, signal: child, preferences: [...request.preferences], requirements: request.free_text_input,
            onTurn: turn => {
              if (closed) return;
              currentTracer()?.startSpan("llm.turn",span,{
                role:"research",input_tokens:turn.input_tokens,output_tokens:turn.output_tokens,
                cache_read_tokens:turn.cache_read_tokens??0,
              },Date.now()-turn.duration_ms).end();
              const inputTokens = turn.input_tokens + (turn.cache_read_tokens ?? 0);
              used += inputTokens + turn.output_tokens;
              account({ inputTokens, outputTokens: turn.output_tokens });
              options.onTurn?.({ ...turn, role: "research", city });
              if (used >= perCity) cap.abort();
            },
          });
          const selected = await Promise.race([span && tracer?.inScope?tracer.inScope(span,collect):collect(),interrupted]);
          child.throwIfAborted();
          item.candidates = selected;
          item.status = selected.length >= days ? "ready" : "insufficient";
        } catch {
          signal.throwIfAborted();
          item.status = timeout.aborted ? "timeout" : cap.signal.aborted ? "budget" : "unavailable";
        } finally {
          closed = true;
          span?.end({ status: child.aborted && signal.aborted ? "cancelled" : item.status, candidates: item.candidates.length, tokens: used });
          child.removeEventListener("abort", stop);
          if (!signal.aborted && item.status === "ready") options.onCityReady?.(item);
          if (!signal.aborted) options.onActivity?.({
            ...activity, phase: "end", at: Date.now(), duration_ms: Date.now() - start,
            is_error: item.status !== "ready",
            label: item.status === "ready" ? `${city} · ${item.candidates.length} 个候选` : `${city} · 由规划助手补查`,
            summary: item.status,
          });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(queue.length, Math.max(1, this.limits.concurrency)) }, worker));
    signal.throwIfAborted();
    const result = await this.planner.run({
      ...options, signal, research: briefs.length ? briefs : undefined, onUsage: account,
      plannerTokenBudget: this.limits.tokenBudget - usage.inputTokens - usage.outputTokens,
    });
    signal.throwIfAborted();
    return { ...result, usage };
  }

  dispose() { return this.planner.dispose(); }
}
