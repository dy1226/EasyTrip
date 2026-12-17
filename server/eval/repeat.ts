import { existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { cases, batch, read, save, variants } from "./experiment-data.ts";
import { price } from "./assessment.ts";
import type { Trace } from "./score.ts";

// 每轮只复用上轮的地图快照。在新目录里轮换三种方案的发起顺序。
if (!process.argv.includes("--paid")) throw Error("重复评测需显式指定 --paid");
let cost = 0;
for (let round = 2; round <= 3; round++) {
  const folder = resolve(import.meta.dirname, "recorded");
  const previous = resolve(folder, round === 2 ? batch : batch + "-r2");
  for (const item of cases) for (const variant of variants) {
    const {trace} = read<{trace: Trace}>(resolve(previous, item.id + "." + variant + ".json"));
    if (trace.failure || !trace.turns.length) throw Error("上轮存在运行异常，请先检查");
    cost += trace.turns.reduce((n,t) => n + price(t.input_tokens,t.cache_read_tokens ?? 0,t.output_tokens), 0);
  }
  if (cost / (round-1) * 3 > 5) throw Error("按前轮估算将超过 5 元，停止追加任务");
  const next = batch + "-r" + round;
  const path = resolve(folder, next);
  mkdirSync(path, {recursive: true});
  if (!existsSync(resolve(path, "map.json"))) save(resolve(path, "map.json"), read(resolve(previous, "map.json")));
  execFileSync(process.execPath, ["--import", "tsx", resolve(import.meta.dirname, "experiment.ts"), "--paid"], {
    env: { ...process.env, EVAL_BATCH: next, EVAL_ROUND: String(round) }, stdio: "inherit", windowsHide: true,
  });
}
