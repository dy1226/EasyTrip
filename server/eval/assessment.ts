import { checkPlan } from "../src/domain/itinerary.ts";
import { createVerifier } from "../src/application/verify-plan.ts";
import type { TripRequest } from "../src/contracts/index.ts";
import type { Trace } from "./score.ts";
import type { Variant } from "./experiment-data.ts";
import type { MapProvider } from "../src/ports/index.ts";

export interface Saved {
  id: string; name: string; fingerprint: string; variant: Variant | "auto"; started: number;
  model: string; request: TripRequest; trace: Trace; plan: unknown; activities: string[];
}
export function p95(values: number[]) {
  if (!values.length) return null;
  return [...values].sort((a,b) => a-b)[Math.ceil(0.95*values.length)-1]!;
}
export function price(input: number, cache: number, output: number) {
  return (input*2 + cache*0.04 + output*8)/1_000_000;
}

// 不沿用各自的 accepted 或 verification 标签作最终判分。用相同规则和只读地图逐次复核。
export async function assess(run: Saved, map: MapProvider, round: number, rawFirst?: unknown) {
  const {trace, request} = run;
  const verify = createVerifier(map, request);
  async function inspect(raw: unknown) {
    const {plan, issues} = checkPlan(raw, request);
    if (plan) {
      for (const day of plan.days) delete day.verification;
      const claimed = plan.budget?.total;
      issues.push(...await verify(plan));
      if (claimed === undefined || Math.abs(claimed - plan.budget!.total) > 1)
        issues.push({code:"BUDGET_DETAIL", message:"原总额与统一口径的明细不符"});
    }
    const pois = plan?.days.flatMap(d => d.verification?.pois ?? []) ?? [];
    const routes = plan?.days.flatMap(d => d.verification?.routes ?? []) ?? [];
    return {
      errors: [...new Set(issues.map(i=>i.code))],
      verified: pois.filter(p=>p.status==="verified").length, pois: pois.length,
      timed: routes.filter(r=>r.minutes!==null).length, routes: routes.length,
    };
  }
  const attempts = trace.turns.flatMap((t,i)=>t.submissions.map(s=>({ ...s, turn: i+1 })));
  const checked: {turn:number; errors:string[]; rejected:string[]; accepted:boolean}[] = [];
  for (const attempt of attempts) {
    const errors = (await inspect(attempt.plan)).errors;
    checked.push({ turn: attempt.turn, errors, rejected: attempt.issues?.map(i => i.code) ?? [], accepted: attempt.accepted });
  }
  const delivered = !trace.failure && !!run.plan && !trace.partial_days?.length;
  const final = delivered ? await inspect(run.plan) : {
    errors: [trace.failure ?? (trace.partial_days?.length ? "PARTIAL" : "NO_PLAN")], verified:0, pois:0, timed:0, routes:0,
  };
  const passed = delivered && !final.errors.length;
  const first = !!checked.length && !checked[0]!.errors.length;
  const rawErrors = rawFirst === undefined ? checked[0]?.errors ?? ["NO_SUBMISSION"] : (await inspect(rawFirst)).errors;
  const retried = !!checked.length && !checked[0]!.accepted && checked.some(a=>a.turn>checked[0]!.turn);
  const tokens = trace.turns.reduce((a,t) => {
    a.input += t.input_tokens;
    a.cached += t.cache_read_tokens ?? 0;
    a.output += t.output_tokens;
    if (t.role==="research") a.research += t.input_tokens + (t.cache_read_tokens ?? 0) + t.output_tokens;
    return a;
  }, {input:0,cached:0,output:0,research:0});
  return {
    id:run.id, name:run.name, variant:run.variant, round, ...final, ...tokens, rawErrors, rawPass:!rawErrors.length, first, delivered, passed,
    constraints:delivered && final.errors.every(e=>e==="BUDGET_DETAIL"), partial:!!trace.partial_days?.length, retried, repaired:retried && passed,
    complete:passed && final.verified === final.pois && final.timed === final.routes,
    ms:trace.duration_ms!, attempts:checked, tools:trace.turns.flatMap(t=>t.tools).length,
    researchStates:run.activities, cost:price(tokens.input,tokens.cached,tokens.output),
    tokens:tokens.input+tokens.cached+tokens.output,
  };
}

export type Observation = Awaited<ReturnType<typeof assess>>;
export function aggregate(rows: Observation[]) {
  if (!rows.length) throw Error("无法汇总空样本");
  const sum = (key: keyof Observation) => rows.reduce((n,r)=>n+Number(r[key]),0);
  const count = rows.length, success = sum("passed");
  return {
    count, rawPass:sum("rawPass"), first:sum("first"), delivered:sum("delivered"), passed:success, partial:sum("partial"),
    constraints:sum("constraints"), complete:sum("complete"), retried:sum("retried"), repaired:sum("repaired"),
    verified:sum("verified"), pois:sum("pois"), timed:sum("timed"), routes:sum("routes"),
    avgMs:sum("ms")/count, p95Ms:p95(rows.map(r=>r.ms)), avgTokens:sum("tokens")/count,
    tokensPerSuccess:success ? sum("tokens")/success : null, research:sum("research"),
    input:sum("input"), cached:sum("cached"), output:sum("output"), cost:sum("cost"),
    costPerSuccess:success ? sum("cost")/success : null, tools:sum("tools"),
    fallback:rows.flatMap(r=>r.researchStates).filter(s=>s!=="ready").length,
    workers:rows.flatMap(r=>r.researchStates).length,
  };
}
