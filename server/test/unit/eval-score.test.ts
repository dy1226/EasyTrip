import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { score, summarize, type Turn } from "../../eval/score.ts";
import { compareEval, toBaseline } from "../../eval/compare.ts";
import { normalizeTripRequest } from "../../src/contracts/index.ts";
import { checkPlan, validateTripRequest } from "../../src/domain/itinerary.ts";

const data = (folder: string) => JSON.parse(readFileSync(
  new URL(`../../eval/${folder}/single-city-4d-budget.json`, import.meta.url), "utf8",
));
const request = normalizeTripRequest(data("cases").request);
const [short, full] = data("fixtures").attempts;
const turn = (...plans: unknown[]): Turn => ({
  input_tokens: 30, output_tokens: 12, duration_ms: 400, tools: plans.map(() => "submit_trip_plan"),
  submissions: plans.map(plan => ({ plan, accepted: plan === full })),
});
const run = (name: string, ...turns: Turn[]) => score(name, request, { turns }, "live");

describe("Agent 评测口径", () => {
  it("首次通过、跨轮修复、修复失败与无提交均按任务计数", () => {
    const r = summarize("live", [
      run("a", turn(), turn(full)), run("b", turn(short), turn(full)),
      run("c", turn(short), turn(short)), run("d", turn()),
    ]);
    expect(r).toMatchObject({
      scored: 4, first_pass_rate: 25, pass_rate: 50, repair_rate: 50, retried: 2, repaired: 1,
      error_counts: { DAY_COUNT: 1, DATE_RANGE: 1, NO_SUBMISSION: 1 },
    });
  });

  it("同一回合提交多次只统计一次用量，不能算跨轮修复", () => {
    const c = run("same", turn(short, full));
    expect(c).toMatchObject({ status: "same_turn", tokens: 42, first: false, retried: false });
    expect(summarize("live", [c]).repair_rate).toBeNull();
  });

  it("工具未接收的合格参数不能计为成功", () => {
    const t = turn(full);
    t.submissions[0]!.accepted = false;
    expect(run("rejected", t).errors).toEqual(["TOOL_REJECTED"]);
  });

  it("识别首次通过退化和负例消失", () => {
    const good = summarize("fixture", [run("a", turn(full)), run("b", turn(short))]);
    const changed = summarize("fixture", [run("a", turn(short), turn(full)), run("b", turn(full))]);
    expect(compareEval(changed, toBaseline(good)).filter(s => s.includes("轨迹"))).toHaveLength(2);
  });

  it("非法日历日期不会中断批量评测", () => {
    const p = structuredClone(full);
    p.days[1].date = "2026-02-30";
    expect(checkPlan(p, request).issues.map(i => i.code)).toContain("INVALID_DATE");
    expect(validateTripRequest({ ...request, start_date: "2026-02-30" })).not.toEqual([]);
  });
});
