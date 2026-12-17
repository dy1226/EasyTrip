import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeTripRequest, type TripRequest } from "../src/contracts/index.ts";
import { checkPlan, validateTripRequest } from "../src/domain/itinerary.ts";
import type { AgentRunner } from "../src/ports/index.ts";
import { render, score, summarize, type CaseResult, type Trace } from "./score.ts";

const here = dirname(fileURLToPath(import.meta.url));
const record = process.argv.includes("--record");
const replay = process.argv.includes("--replay");
const live = !process.argv.includes("--fixture") && !replay && (record || process.argv.includes("--live") || process.env.EVAL_LIVE === "1");
const mode = live ? "live" : replay ? "replay" : "fixture";
const batch = process.env.EVAL_BATCH ?? "";
if (batch && !/^[a-z0-9_-]+$/i.test(batch)) throw new Error("无效的批次名");
const recordings = resolve(here, "recorded", batch);
const concurrency = Number(process.env.EVAL_CONCURRENCY ?? 1);
if (![1, 2, 3].includes(concurrency)) throw new Error("并行度应为 1 到 3");
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const save = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data, null, 2) + "\n");

async function runLive(agent: AgentRunner, request: TripRequest): Promise<Trace> {
  const trace: Trace = { turns: [] };
  const start = Date.now();
  try {
    const result = await agent.run({
      signal: AbortSignal.timeout(240_000),
      request, taskId: "eval-" + crypto.randomUUID(),
      onTurn: turn => trace.turns.push(turn),
    });
    if (result.partial) trace.partial_days = result.partial.recovery.failed.map(f => f.day_index);
    const accepted = trace.turns.some(t => t.submissions.some(s => s.accepted));
    if (Boolean(result.plan) !== accepted) trace.failure = "MISSING_TRACE";
  } catch {
    trace.failure = "RUN_ERROR";
  }
  trace.duration_ms = Date.now() - start;
  return trace;
}

async function main() {
  const cases: CaseResult[] = [];
  const files = readdirSync(resolve(here, "cases")).filter(f => f.endsWith(".json")).sort();
  if (!files.length) throw new Error("评测用例为空");
  let app: import("../src/app.ts").AppContext | undefined;
  if (live) {
    for (const file of ["../../.env", "../.env"]) {
      const path = resolve(here, file);
      if (existsSync(path)) { process.loadEnvFile(path); break; }
    }
    const { createApp } = await import("../src/app.ts");
    app = await createApp({ skipTaskReconciliation: true });
    if (record) mkdirSync(recordings, { recursive: true });
  }
  const pending = [...files];
  const seen = new Set<string>();
  const worker = async () => {
    for (let file = pending.shift(); file; file = pending.shift()) {
      const data = json(resolve(here, "cases", file));
      if (data.fixture_only && mode !== "fixture") continue;
      const name: string = data.name;
      const request = normalizeTripRequest(data.request);
      const errors = validateTripRequest(request);
      if (errors.length || seen.has(name)) throw new Error(`${name}: ${errors.join(", ") || "用例重名"}`);
      seen.add(name);
      const path = resolve(recordings, file);
      let trace: Trace;
      if (app) {
        trace = await runLive(app.agent, request);
        if (record) save(path, { request, trace });
      } else if (replay) {
        const saved = json(path);
        if (JSON.stringify(saved.request) !== JSON.stringify(request)) throw new Error(name + " 录制请求已变更");
        trace = saved.trace;
      } else {
        const fixture: { attempts: unknown[] } = json(resolve(here, "fixtures", file));
        // 合成数据只包含逐轮候选。运行当前校验规则，检测负例被错误放行的情况。
        trace = { turns: fixture.attempts.map(plan => ({
          duration_ms: 0, input_tokens: 0, output_tokens: 0, tools: ["submit_trip_plan"],
          submissions: [{ plan, accepted: !!checkPlan(plan, request).plan }],
        })) };
      }
      cases.push(score(name, request, trace, mode));
    }
  };
  try {
    const workers = await Promise.allSettled(Array.from({ length: live ? concurrency : 1 }, worker));
    const failed = workers.find(w => w.status === "rejected");
    if (failed) throw failed.reason;
    cases.sort((a, b) => a.name.localeCompare(b.name, "zh"));
  } finally {
    await app?.close();
  }
  if (!cases.length) throw new Error("未找到适用的样本");
  const report = summarize(mode, cases);
  const markdown = render(report);
  const prefix = batch ? mode + "." + batch : mode;
  save(resolve(here, mode === "fixture" ? "report.json" : prefix + ".json"), report);
  writeFileSync(resolve(here, mode === "fixture" ? "latest.md" : prefix + ".md"), markdown);
  console.log(markdown);
}

await main();
