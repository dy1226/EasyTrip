import { selectSuite } from "./suite.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { PiAgentRunner } from "../src/adapters/pi/agent-runner.ts";
import { createResearcher } from "../src/adapters/pi/research.ts";
import { TripSupervisor } from "../src/application/supervisor.ts";
import { AmapPoiSearchProvider } from "../src/adapters/browser/browser-search.ts";
import { createLogger, SystemClock } from "../src/adapters/system.ts";
import { createVerifier } from "../src/application/verify-plan.ts";
import { TripPlanSchema } from "../src/contracts/index.ts";
import type { AgentRunner, AgentRunResult } from "../src/ports/index.ts";
import { settings, cases as benchmark, snapshotPath, liveMap, read, root, variants as arms, fileOf, save, type Variant } from "./experiment-data.ts";
import { snapshotMap, type Snapshot } from "./experiment-map.ts";
import { holdoutCases } from "./route-cases.ts";
import type { Trace, Turn } from "./score.ts";

const original = "4506bf6bf835b7e8b34fea37f9eb6e3ddc6def61";
// 只读取已固定的 Git 版本，不改工作区或当前分支。
async function loadOriginal() {
  const cwd = resolve(import.meta.dirname, "..");
  const dest = resolve(cwd, "data", "experiment-" + original);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  for (const path of git("ls-tree", "-r", "--name-only", original, "--", "src").trim().split("\n")) {
    if (!/^src\/[a-zA-Z0-9_/-]+\.ts$/.test(path)) throw Error("原版目录有非预期文件");
    const out = resolve(dest, path);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, git("show", original + ":server/" + path));
  }
  const module = await import(pathToFileURL(resolve(dest, "src/adapters/pi/agent-runner.ts")).href);
  return module.PiAgentRunner as typeof PiAgentRunner;
}

function originalTurns(result: AgentRunResult): Turn[] {
  if (!result.sessionFile) throw Error("缺少原版会话");
  const messages = readFileSync(result.sessionFile, "utf8").trim().split("\n").map(s => JSON.parse(s).message)
    .filter(m => m?.role === "assistant");
  const turns = messages.map(m => {
    const calls = m.content.filter((c: { type: string }) => c.type === "toolCall");
    return {
      role: "planner" as const, duration_ms: 0, input_tokens: m.usage.input, output_tokens: m.usage.output,
      cache_read_tokens: m.usage.cacheRead, tools: calls.map((c: {name: string}) => c.name),
      submissions: calls.filter((c: {name: string}) => c.name === "submit_trip_plan")
        .map((c: {arguments: unknown}) => ({ plan: c.arguments, accepted: false })),
    };
  });
  const last = turns.flatMap(t => t.submissions).at(-1);
  if (last && result.plan) last.accepted = true;
  return turns;
}

async function main() {
  if (!process.argv.includes("--paid")) throw Error("付费评测需要显式指定 --paid");
  const config = settings(), s = config.settings;
  if (!s.openai_api_key || !s.vite_amap_web_key || new URL(s.openai_base_url).hostname !== "api.deepseek.com" ||
    [s.collector_model_id, s.planner_model_id].some(model => (model || s.openai_model) !== "deepseek-flash"))
    throw Error("本批次仅允许已配置的官方 deepseek-flash");
  const focused = process.argv.includes("--focused");
  const context = focused || process.argv.includes("--context");
  if (context && process.env.EVAL_ROUND && process.env.EVAL_ROUND !== "1")
    throw Error("上下文对照实验仅支持独立单轮批次");
  if (context && (!process.env.EVAL_BATCH || process.argv.includes("--holdout")))
    throw Error("上下文实验请指定独立 EVAL_BATCH，不可与 --holdout 混用");
  const holdout = process.argv.includes("--holdout");
  if (holdout && !process.env.EVAL_BATCH) throw Error("请为新请求指定独立的 EVAL_BATCH");
  const suite = selectSuite(benchmark);
  const cases = suite ?? (holdout ? holdoutCases : benchmark);
  type Arm = Variant | "auto" | "full" | "compact" | "focused";
  const variants: readonly Arm[] = suite ? ["auto"] : focused ? ["focused"] : context ? ["full","compact"] : holdout ? ["multi", "auto"] : arms;
  const Base = suite || context || holdout ? PiAgentRunner : await loadOriginal();
  const snapshot = read<Snapshot>(snapshotPath);
  const fingerprint = createHash("sha256").update(JSON.stringify(snapshot.cities)).digest("hex");
  if (!cases.every(c => c.request.cities.every(item => snapshot.cities[item.city]))) throw Error("地图快照不完整");
  const map = snapshotMap(snapshot, liveMap(config), () => save(snapshotPath, snapshot));
  const logger = createLogger("error"), clock = new SystemClock();
  const round = Number(process.env.EVAL_ROUND ?? 1);
  if (![1, 2, 3].includes(round)) throw Error("轮次必须是 1、2 或 3");
  if (suite && round>2) throw Error("独立套件仅需两轮");
  const key = (id:string)=>suite ? id+"-r"+round : id;
  const tasks = cases.flatMap((item, i) => variants.map((_, j) => ({ item, variant: variants[(i + j + round - 1) % variants.length]! })));
  const dir = resolve(root, "runtime");
  const run = async (item: typeof cases[number], variant: Arm) => {
    const path = fileOf(key(item.id), variant);
    if (existsSync(path)) {
      const prior = read<{ fingerprint: string; request: unknown; contextMode?: string }>(path);
      if (suite && prior.contextMode!=="focused") throw Error("套件上下文模式不一致");
      if (context && prior.contextMode !== variant) throw Error("上下文模式不一致，请更换批次");
      if (prior.fingerprint !== fingerprint || JSON.stringify(prior.request) !== JSON.stringify(item.request))
        throw Error("批次数据不一致，请更换 EVAL_BATCH");
      return;
    }
    const dataDir = resolve(dir, key(item.id), variant);
    mkdirSync(dataDir, { recursive: true });
    const isolated: typeof config = { ...config, dataDir, contextMode: suite ? "focused" : variant==="compact" || variant==="focused" ? variant : "full" };
    const mode = context ? "auto" : variant;
    const Runner = variant === "original" ? Base : PiAgentRunner;
    const planner = new Runner({
      map, content: new AmapPoiSearchProvider(map), logger, clock, config: isolated,
      cache: { async get() { return null; }, async set() {} },
    });
    const agent: AgentRunner = mode === "multi" || mode === "auto" ? new TripSupervisor(planner, createResearcher(isolated, map),
      { mode, concurrency: 3, timeoutMs: 45000, tokenBudget: 60000 }) : planner;
    const trace: Trace = { turns: [] };
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(240000)]);
    const started = Date.now();
    let result: AgentRunResult | undefined, tokens = 0;
    const activities: string[] = [];
    try {
      result = await agent.run({
        taskId: crypto.randomUUID(), request: item.request, signal,
        onTurn: t => trace.turns.push(t),
        onActivity: a => { if (a.tool === "research_city" && a.phase === "end") activities.push(a.summary ?? ""); },
        onUsage: u => { tokens += u.inputTokens + u.outputTokens; if (tokens >= 60000) stop.abort(); },
      });
      if (variant === "original") trace.turns = originalTurns(result);
      if (result.partial) trace.partial_days = result.partial.recovery.failed.map(f => f.day_index);
    } catch (err) {
      trace.failure = "RUN_ERROR";
      console.error(item.id, variant, (err as Error).name);
    } finally {
      trace.duration_ms = Date.now() - started;
      if (signal.aborted) trace.failure = stop.signal.aborted ? "BUDGET" : "TIMEOUT";
      await agent.dispose();
    }
    save(path, { ...item, fingerprint, variant: context ? "auto" : variant, contextMode: isolated.contextMode, round, model: "deepseek-flash", started, trace, activities, plan: result?.plan ?? null });
    console.log(item.id, variant, trace.failure ?? (result?.plan ? "ok" : result?.partial ? "partial" : "failed"), trace.duration_ms);
  };
  const worker = async () => {
    for (let task = tasks.shift(); task; task = tasks.shift()) await run(task.item, task.variant);
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  // 原版未做在线路线核验。计时结束后补齐其路段，在同一快照上复核所有版本。
  for (const item of cases) for (const variant of variants) {
    const saved = read<{plan: unknown; trace: Trace}>(fileOf(key(item.id), variant));
    const verify = createVerifier(map, item.request);
    for (const raw of [saved.plan, ...saved.trace.turns.flatMap(t => t.submissions.map(x => x.plan))]) {
      const parsed = TripPlanSchema.safeParse(raw);
      if (parsed.success) await verify(parsed.data);
    }
  }
  console.log("snapshot routes", Object.keys(snapshot.routes).length);
}

await main();
