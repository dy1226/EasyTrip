/**
 * eval 回归门禁：对比本次 report.json 与基线 baseline.json。
 *
 * 用法：npm run eval && npm run eval:check
 * 更新基线：npm run eval && npm run eval:baseline
 *
 * 没有样本或基线时拒绝放行。
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareEval, toBaseline, type EvalBaseline, type EvalReport } from "../eval/compare.ts";

const here = dirname(fileURLToPath(import.meta.url));
const reportPath = resolve(here, "..", "eval", "report.json");
const baselinePath = resolve(here, "..", "eval", "baseline.json");
const update = process.argv.includes("--update");

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

if (!existsSync(reportPath)) {
  console.error(`[eval:check] 找不到 ${reportPath}，请先运行 npm run eval`);
  process.exit(1);
}

const report = readJson<EvalReport>(reportPath);

if (!report.scored || report.scored !== report.cases.length || report.mode !== "fixture") {
  console.error("[eval:check] 合成回放样本为空或报告不完整");
  process.exit(1);
}
if (!update && !existsSync(baselinePath)) {
  console.error("[eval:check] 缺少已审核的基线");
  process.exit(1);
}
if (update) {
  writeFileSync(baselinePath, `${JSON.stringify(toBaseline(report), null, 2)}\n`, "utf8");
  console.log(`[eval:check] 已写入基线 ${baselinePath}（通过率 ${report.pass_rate}%）`);
  process.exit(0);
}

const baseline = readJson<EvalBaseline>(baselinePath);
const problems = compareEval(report, baseline);

if (problems.length > 0) {
  console.error("[eval:check] 回归检测失败：");
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error("确认是有意变更后，运行 npm run eval:baseline 更新基线。");
  process.exit(1);
}

console.log(`[eval:check] 通过：通过率 ${report.pass_rate}%（基线 ${baseline.pass_rate}%）`);
