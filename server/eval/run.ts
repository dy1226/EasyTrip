/**
 * 评测集（eval harness）。
 *
 * 现有的 E2E 用写死的合法计划证明"流程能跑通"；这里要做的是量化"模型生成的计划有多好"：
 * 对每个 golden 请求，拿到一份模型输出（录制的 JSON，或 EVAL_LIVE=1 时现场调用 agent），
 * 跑与生产完全相同的三道校验（结构 / 内容 / 城市分配），统计：
 *   - 首次通过率
 *   - 每类错误的出现次数（最常见的字段错误）
 *   - 平均耗时、平均 token（仅 live 模式）
 *
 * 用法：
 *   npm run eval                # 只评测 eval/recorded 下已录制的输出（无需 Key）
 *   EVAL_LIVE=1 npm run eval    # 现场调用真实模型（需要配置 LLM Key）
 *   EVAL_LIVE=1 npm run eval -- --record   # 现场调用并把输出写回 eval/recorded（建立基线）
 *
 * 结果写入 eval/report.md（人读）与 eval/report.json（CI 门禁读）。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TripPlanSchema, normalizeTripRequest } from "../src/contracts/index.ts";
import { validateCityAllocation, validateItinerary } from "../src/domain/itinerary.ts";

const here = dirname(fileURLToPath(import.meta.url));
const casesDir = resolve(here, "cases");
const recordedDir = resolve(here, "recorded");
const reportPath = resolve(here, "report.md");
const reportJsonPath = resolve(here, "report.json");
/** 显式要求现场跑并录制输出。 */
const recordMode = process.argv.includes("--record");

/**
 * live 模式直接调用 createApp，不经过 main.ts，所以这里自己加载 .env。
 * 已存在的环境变量优先（CI / 容器仍以真实环境为准）。
 */
function loadDotEnv(): void {
  const loadEnvFile = (process as unknown as { loadEnvFile?: (path: string) => void }).loadEnvFile;
  if (typeof loadEnvFile !== "function") return;
  const root = resolve(here, "..", "..");
  for (const candidate of [resolve(root, ".env"), resolve(root, "server", ".env")]) {
    if (existsSync(candidate)) {
      loadEnvFile(candidate);
      return;
    }
  }
}

interface EvalCase {
  name: string;
  request: Record<string, unknown>;
}

interface CaseResult {
  name: string;
  passed: boolean;
  errors: string[];
  source: "recorded" | "live" | "missing";
  durationMs?: number;
  tokens?: number;
}

/** 把错误文本归类，便于统计"最常见的字段错误"。 */
function classify(error: string): string {
  if (error.includes("day_index")) return "day_index 不连续/错误";
  if (error.includes("不连续")) return "日期不连续";
  if (error.includes("缺少早餐")) return "缺少早餐";
  if (error.includes("缺少午餐")) return "缺少午餐";
  if (error.includes("缺少晚餐")) return "缺少晚餐";
  if (error.includes("没有任何景点")) return "某天没有景点";
  if (error.includes("预算合计")) return "预算分项与合计不一致";
  if (error.includes("应在")) return "城市分配错误";
  if (error.includes("坐标非法")) return "坐标非法";
  if (error.includes("一致")) return "首末日与日期区间不一致";
  return "其他";
}

async function evaluate(plan: unknown, request: Record<string, unknown>): Promise<string[]> {
  const parsed = TripPlanSchema.safeParse(plan);
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  }
  const normalized = normalizeTripRequest(request);
  return [...validateItinerary(parsed.data), ...validateCityAllocation(normalized, parsed.data)];
}

async function runLive(request: Record<string, unknown>): Promise<{ plan: unknown; durationMs: number; tokens: number }> {
  // 动态导入：离线模式不需要加载 agent / 模型相关依赖。
  const { createApp } = await import("../src/app.ts");
  const { config, agent } = await createApp();
  const started = Date.now();
  let tokens = 0;
  const result = await agent.run({
    request,
    taskId: `eval-${started}`,
    signal: new AbortController().signal,
    onUsage: (usage) => {
      tokens += usage.inputTokens + usage.outputTokens;
    },
  });
  return { plan: result.plan, durationMs: Date.now() - started, tokens };
}

async function main(): Promise<void> {
  loadDotEnv();
  const cases: EvalCase[] = readdirSync(casesDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(resolve(casesDir, name), "utf8")) as EvalCase)
    .sort((a, b) => a.name.localeCompare(b.name));

  const live = process.env.EVAL_LIVE === "1" || recordMode;
  const results: CaseResult[] = [];

  for (const testCase of cases) {
    const file = resolve(recordedDir, `${testCase.name}.json`);
    let plan: unknown;
    let source: CaseResult["source"] = "recorded";
    let durationMs: number | undefined;
    let tokens: number | undefined;

    if (live) {
      const liveResult = await runLive(testCase.request);
      plan = liveResult.plan;
      durationMs = liveResult.durationMs;
      tokens = liveResult.tokens;
      source = "live";
      // 录制：把模型输出写回 recorded，供离线回归使用。
      if (recordMode && plan) {
        mkdirSync(recordedDir, { recursive: true });
        writeFileSync(file, JSON.stringify(plan, null, 2), "utf8");
        console.log(`[record] 已保存 ${testCase.name}`);
      }
    } else if (existsSync(file)) {
      // 单条录制文件损坏不应让整个评测崩溃：记为失败并给出可读原因。
      try {
        plan = JSON.parse(readFileSync(file, "utf8"));
      } catch (error) {
        results.push({
          name: testCase.name,
          passed: false,
          errors: [`录制文件无法解析: ${(error as Error).message}`],
          source: "recorded",
        });
        continue;
      }
    } else {
      results.push({ name: testCase.name, passed: false, errors: [], source: "missing" });
      continue;
    }

    const errors = plan ? await evaluate(plan, testCase.request) : ["模型没有提交计划"];
    results.push({ name: testCase.name, passed: errors.length === 0, errors, source, durationMs, tokens });
  }

  const scored = results.filter((result) => result.source !== "missing");
  const passed = scored.filter((result) => result.passed).length;
  const rate = scored.length === 0 ? 0 : Math.round((passed / scored.length) * 100);

  const errorCounts = new Map<string, number>();
  for (const result of results) {
    for (const error of result.errors) {
      const key = classify(error);
      errorCounts.set(key, (errorCounts.get(key) ?? 0) + 1);
    }
  }
  const topErrors = [...errorCounts.entries()].sort((a, b) => b[1] - a[1]);
  const avgMs = scored.filter((r) => r.durationMs).reduce((sum, r) => sum + (r.durationMs ?? 0), 0) /
    Math.max(1, scored.filter((r) => r.durationMs).length);
  const avgTokens = scored.filter((r) => r.tokens !== undefined).reduce((sum, r) => sum + (r.tokens ?? 0), 0) /
    Math.max(1, scored.filter((r) => r.tokens !== undefined).length);

  const lines = [
    "# EasyTrip 评测报告",
    "",
    `- 模式：${live ? "live（真实模型）" : "recorded（录制输出）"}`,
    `- 用例：${results.length}（已评分 ${scored.length}）`,
    `- 首次通过率：**${rate}%**（${passed}/${scored.length}）`,
    ...(live
      ? [`- 平均耗时：${Math.round(avgMs)} ms`, `- 平均 token：${Math.round(avgTokens)}`]
      : []),
    "",
    "| 用例 | 结果 | 来源 | 耗时 | token | 错误 |",
    "| --- | --- | --- | --- | --- | --- |",
    ...results.map(
      (result) =>
        `| ${result.name} | ${result.source === "missing" ? "跳过" : result.passed ? "通过" : "失败"} | ${result.source} | ${result.durationMs ? `${result.durationMs} ms` : "-"} | ${result.tokens ?? "-"} | ${result.errors.join("；") || "-"} |`,
    ),
    "",
    "## 最常见的错误",
    "",
    ...(topErrors.length === 0 ? ["无"] : topErrors.map(([key, count]) => `- ${key}：${count} 次`)),
    "",
  ];

  mkdirSync(recordedDir, { recursive: true });
  writeFileSync(reportPath, lines.join("\n"), "utf8");

  // 机器可读报告：CI 门禁（scripts/check-eval-regression.ts）读这个文件。
  const reportJson = {
    mode: live ? "live" : "recorded",
    generated_at: new Date().toISOString(),
    pass_rate: rate,
    passed,
    scored: scored.length,
    cases: results.map((result) => ({
      name: result.name,
      passed: result.passed,
      source: result.source,
      errors: result.errors,
      duration_ms: result.durationMs ?? null,
      tokens: result.tokens ?? null,
    })),
    error_counts: Object.fromEntries(topErrors),
    avg_ms: Math.round(avgMs),
    avg_tokens: Math.round(avgTokens),
  };
  writeFileSync(reportJsonPath, `${JSON.stringify(reportJson, null, 2)}\n`, "utf8");

  console.log(lines.join("\n"));
  if (!live && scored.length === 0) {
    console.log("\n提示：eval/recorded 下没有录制输出。先跑 EVAL_LIVE=1 生成，或手动放入计划的 JSON。");
  }
}

await main();
