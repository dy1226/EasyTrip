/**
 * eval 报告对比：纯函数，供脚本与单测共用。
 *
 * 失败条件（任一）：
 *  - 通过率低于基线；
 *  - 出现基线中没有的错误类别（新的失败模式）；
 *  - 有基线里通过、这次失败的用例（按名字精确定位）。
 */

export interface EvalBaseline {
  mode: string;
  pass_rate: number;
  scored: number;
  passed_cases: string[];
  outcomes: Record<string, string>;
  error_counts: Record<string, number>;
}

export interface EvalReport {
  mode: string;
  pass_rate: number;
  passed: number;
  scored: number;
  cases: Array<{ name: string; passed: boolean; source: string; errors: string[]; status?: string; attempts?: { issues: { code: string }[] }[] }>;
  error_counts: Record<string, number>;
}

/** 返回问题列表；空数组表示没有回归。 */
export function compareEval(report: EvalReport, baseline: EvalBaseline): string[] {
  const problems: string[] = [];

  if (report.mode !== baseline.mode) problems.push("评测模式不一致");
  if (report.scored !== baseline.scored) problems.push("评分数量改变");
  const outcomes = toBaseline(report).outcomes;
  if (!baseline.outcomes) return ["基线缺少逐次提交结果"];
  for (const [name, expected] of Object.entries(baseline.outcomes)) {
    if (outcomes[name] !== expected) problems.push(`提交轨迹变更：${name}，预期 ${expected}，实际 ${outcomes[name] ?? "缺失"}`);
  }

  if (report.pass_rate < baseline.pass_rate) {
    problems.push(`通过率下降：${baseline.pass_rate}% -> ${report.pass_rate}%`);
  }

  for (const [kind, count] of Object.entries(report.error_counts)) {
    if (!(kind in baseline.error_counts) && count > 0) {
      problems.push(`新增错误类别「${kind}」出现 ${count} 次`);
    }
  }

  const passedNow = new Set(report.cases.filter((item) => item.passed).map((item) => item.name));
  for (const name of baseline.passed_cases) {
    if (!passedNow.has(name)) problems.push(`用例回退：${name}`);
  }

  return problems;
}

/** 从报告推导基线（用于首次建立或有意更新）。 */
export function toBaseline(report: EvalReport): EvalBaseline {
  return {
    mode: report.mode,
    pass_rate: report.pass_rate,
    scored: report.scored,
    outcomes: Object.fromEntries(report.cases.map(c => {
      const sequence = c.attempts?.map(a => a.issues.map(i => i.code).join("+") || "OK");
      return [c.name, [c.status, sequence?.join(" -> "), c.errors.join("+")].filter(Boolean).join(" | ")];
    })),
    passed_cases: report.cases.filter((item) => item.passed).map((item) => item.name),
    error_counts: report.error_counts,
  };
}
