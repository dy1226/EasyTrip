import { describe, expect, it } from "vitest";
import { compareEval, toBaseline, type EvalReport } from "../../eval/compare.ts";

/**
 * eval 回归门禁的判定逻辑：纯函数，直接覆盖"通过率下降 / 新错误类别 / 用例回退"三条规则。
 */

function report(overrides: Partial<EvalReport> = {}): EvalReport {
  return {
    mode: "recorded",
    pass_rate: 100,
    passed: 2,
    scored: 2,
    cases: [
      { name: "单城一日", passed: true, source: "recorded", errors: [] },
      { name: "双城两日", passed: true, source: "recorded", errors: [] },
    ],
    error_counts: {},
    ...overrides,
  };
}

describe("compareEval", () => {
  it("与基线一致时没有回归", () => {
    expect(compareEval(report(), toBaseline(report()))).toEqual([]);
  });

  it("通过率下降被检出", () => {
    const baseline = toBaseline(report());
    const worse = report({ pass_rate: 50, passed: 1 });
    expect(compareEval(worse, baseline).join()).toMatch(/通过率下降/);
  });

  it("新增错误类别被检出", () => {
    const baseline = toBaseline(report());
    const withNewError = report({ error_counts: { "日期不连续": 1 } });
    expect(compareEval(withNewError, baseline).join()).toMatch(/新增错误类别/);
  });

  it("已有错误类别出现次数变化不算回归", () => {
    const baseline = toBaseline(report({ error_counts: { "缺少早餐": 1 } }));
    const current = report({ error_counts: { "缺少早餐": 3 } });
    expect(compareEval(current, baseline)).toEqual([]);
  });

  it("基线里通过的用例这次失败被检出", () => {
    const baseline = toBaseline(report());
    const regressed = report({
      pass_rate: 100,
      cases: [
        { name: "单城一日", passed: true, source: "recorded", errors: [] },
        { name: "双城两日", passed: false, source: "recorded", errors: ["缺少晚餐"] },
      ],
    });
    expect(compareEval(regressed, baseline).join()).toMatch(/用例回退：双城两日/);
  });
});
