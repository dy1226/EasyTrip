import type { AgentRunnerOptions } from "../src/ports/index.ts";
import type { TripRequest } from "../src/contracts/index.ts";
import { checkPlan } from "../src/domain/itinerary.ts";

export type Turn = Parameters<NonNullable<AgentRunnerOptions["onTurn"]>>[0];
export interface Trace {
  turns: Turn[];
  duration_ms?: number;
  failure?: string;
  partial_days?: number[];
}

export function score(name: string, request: TripRequest, trace: Trace, source: string) {
  const { turns } = trace;
  const attempts = turns.flatMap((turn, i) => turn.submissions.map(s => {
    const { issues } = checkPlan(s.plan, request);
    if (!issues.length && s.issues?.length) issues.push(...s.issues);
    if (!s.accepted && !issues.length) issues.push({ code: "TOOL_REJECTED", message: "工具未接收计划" });
    return { turn: i + 1, accepted: s.accepted, issues };
  }));
  const accepted = attempts.find(a => a.accepted);
  const last = accepted ?? attempts.at(-1);
  const errors = trace.failure ? [trace.failure] : last ? last.issues.map(i => i.code) : ["NO_SUBMISSION"];
  const passed = !!accepted && !errors.length;
  const first = passed && !!attempts[0]?.accepted && attempts[0].issues.length === 0;
  const retried = attempts.some(a => a.turn > attempts[0]!.turn) && !first;
  const final = turns.flatMap(t => t.submissions).find(s => s.accepted);
  const days = final && passed ? checkPlan(final.plan, request).plan?.days : undefined;
  const pois = days?.flatMap(day => day.verification?.pois ?? []) ?? [];
  const routes = days?.flatMap(day => day.verification?.routes ?? []) ?? [];
  const verification = pois.length ? {
    verified: pois.filter(p => p.status === "verified").length, pois: pois.length,
    timed: routes.filter(r => r.minutes !== null).length, routes: routes.length,
    degraded: pois.some(p => p.status !== "verified") || routes.some(r => r.minutes === null),
  } : undefined;
  const usage = turns.map(({ submissions, ...turn }) => turn);
  return {
    name, source, passed, first, retried, errors, attempts, verification, turns: usage,
    partial_days: trace.partial_days,
    status: trace.partial_days?.length ? "partial" : !passed ? "failed" : first ? "first_pass" : retried ? "repaired" : "same_turn",
    duration_ms: trace.duration_ms ?? null,
    tokens: source === "fixture" || !turns.length ? null :
      turns.reduce((sum, t) => sum + t.input_tokens + t.output_tokens, 0),
  };
}

export type CaseResult = ReturnType<typeof score>;

export function summarize(mode: string, cases: CaseResult[]) {
  const evidence = cases.flatMap(c => c.verification ? [c.verification] : []);
  const verification = evidence.length ? {
    assessed: evidence.length, degraded: evidence.filter(e => e.degraded).length,
    verified: evidence.reduce((n, e) => n + e.verified, 0), pois: evidence.reduce((n, e) => n + e.pois, 0),
    timed: evidence.reduce((n, e) => n + e.timed, 0), routes: evidence.reduce((n, e) => n + e.routes, 0),
  } : undefined;
  const scored = cases.length;
  const passed = cases.filter(c => c.passed).length;
  const first = cases.filter(c => c.first).length;
  const retried = cases.filter(c => c.retried).length;
  const repaired = cases.filter(c => c.status === "repaired").length;
  const percent = (n: number, d: number) => d ? Math.round(10000 * n / d) / 100 : 0;
  const error_counts: Record<string, number> = {};
  for (const c of cases) {
    for (const code of c.errors) error_counts[code] = (error_counts[code] ?? 0) + 1;
  }
  const mean = (values: (number | null)[]) => {
    const xs = values.filter(v => v !== null);
    return xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
  };
  return {
    mode, scored, passed, partial: cases.filter(c => c.status === "partial").length, verification, pass_rate: percent(passed, scored), first, first_pass_rate: percent(first, scored),
    repaired, retried, repair_rate: retried ? percent(repaired, retried) : null,
    avg_ms: mean(cases.map(c => c.duration_ms)), avg_tokens: mean(cases.map(c => c.tokens)),
    error_counts, cases,
  };
}

export function render(report: ReturnType<typeof summarize>) {
  const r = report;
  const mode = r.mode === "fixture" ? "合成回放，仅验证规则与统计，含预期失败样本" :
    r.mode === "live" ? "真实模型" : "真实模型历史轨迹回放";
  return [
    "# TripStar Agent 评测", "", mode, "",
    `首次通过 ${r.first}/${r.scored}（${r.first_pass_rate}%），最终通过 ${r.passed}/${r.scored}（${r.pass_rate}%）`,
    r.retried ? `跨轮修复成功 ${r.repaired}/${r.retried}（${r.repair_rate}%）` : "无跨轮修复样本",
    ...(r.partial ? [`部分交付 ${r.partial} 份，未计入最终通过`] : []),
    ...(r.verification ? [
      `景点已匹配 ${r.verification.verified}/${r.verification.pois}，路段有耗时 ${r.verification.timed}/${r.verification.routes}，含待确认项的行程 ${r.verification.degraded}/${r.verification.assessed}`,
    ] : []),
    ...(r.avg_ms === null ? [] : [`平均耗时 ${r.avg_ms} ms，平均 Token ${r.avg_tokens ?? "未知"}`]),
    "", "| 用例 | 结果 | 提交次数 | 各次提交结果 | 耗时 ms | Token |",
    "| --- | --- | ---: | --- | ---: | ---: |",
    ...r.cases.map(c => {
      const attempts = c.attempts.map(a => [...new Set(a.issues.map(i => i.code))].join(", ") || "通过");
      if (!c.passed && !attempts.includes(c.errors.join(", "))) attempts.push(c.errors.join(", "));
      return `| ${c.name} | ${c.status}${c.verification?.degraded ? "（含待确认）" : ""} | ${c.attempts.length} | ${attempts.join(" → ")} | ${c.duration_ms ?? "-"} | ${c.tokens ?? "-"} |`;
    }), "",
  ].join("\n");
}
