import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { aggregate, assess, type Saved, type Observation } from "./assessment.ts";
import { snapshotMap, type Snapshot } from "./experiment-map.ts";
import { fileOf, read, snapshotPath } from "./experiment-data.ts";
import { holdoutCases } from "./route-cases.ts";
import { decideRoute } from "../src/application/agent-route.ts";

const snapshot = read<Snapshot>(snapshotPath);
const fingerprint = createHash("sha256").update(JSON.stringify(snapshot.cities)).digest("hex");
const map = snapshotMap(snapshot);
const modes = ["multi","auto"] as const;
const rows:Observation[]=[];
const dates = new Set<string>();
for(const item of holdoutCases) for(const mode of modes) {
  const run = read<Saved>(fileOf(item.id,mode));
  if(run.name!==item.name || run.variant!==mode || run.model!=="deepseek-flash" || run.fingerprint!==fingerprint ||
     run.id!==item.id || !isDeepStrictEqual(run.request,JSON.parse(JSON.stringify(item.request))))
    throw Error("实验记录与请求不匹配 "+item.id);
  dates.add(new Date(run.started+8*3600000).toISOString().slice(0,10));
  const row=await assess(run,map,1);
  const expected=decideRoute(item.request,60000,mode);
  if (!run.trace.failure && row.researchStates.length !== (expected.route==="multi" ? expected.cities.size : 0))
    throw Error("实际研究会话数与路由决策不一致 "+item.id);
  rows.push(row);
}
const totals = (mode:typeof modes[number], subset=rows)=>aggregate(subset.filter(r=>r.variant===mode));
const multi=totals("multi"), auto=totals("auto");
const changedIds=new Set(holdoutCases.filter(c=>decideRoute(c.request,60000).route==="single").map(c=>c.id));
const switched=rows.filter(r=>changedIds.has(r.id));
const seconds=(ms:number)=>(ms/1000).toFixed(1);
const text=[
  "# 自适应 Agent 路由 · 新请求实测",
  "",
  [...dates].join("、")+" 使用官方 deepseek-flash，在第四阶段的高德城市候选快照上按需补查路段。4 个新增请求各执行一次强制多 Agent 和一次自动路由，轮换两组发起顺序。单任务预算 60000 Token。下表按研究会话记录确认实际执行路径。",
  "",
  "| 请求 | 配置 | 实际路径 | 研究会话 | Token | 秒 | 景点核实 | 路段耗时 | 最终复核 |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ...rows.map(r=>"| "+[r.name,r.variant,r.researchStates.length?"多 Agent":r.delivered?"单 Agent":"未确认",r.researchStates.length,r.tokens,
    seconds(r.ms),r.verified+"/"+r.pois,r.timed+"/"+r.routes,r.errors.join(", ")||(r.complete?"全证据通过":"通过，部分待确认")].join(" | ")+" |"),
  "",
  "| 配置 | 平均 Token | 平均秒 | 最终通过 | 全证据通过 | 已核实景点 | 已知路段 |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...[multi,auto].map((x,i)=>"| "+[modes[i],Math.round(x.avgTokens),seconds(x.avgMs),x.passed+"/"+x.count,
    x.complete+"/"+x.count,x.verified+"/"+x.pois,x.timed+"/"+x.routes].join(" | ")+" |"),
  "",
  "自动路由相对固定多 Agent 的平均 Token 变化为 "+((auto.avgTokens/multi.avgTokens-1)*100).toFixed(1)+"%。统计包含缓存输入、输出和所有城市研究回合。",
  "",
  ...(switched.length ? ["单看实际切换路径的 "+changedIds.size+" 对，平均 Token 从 "+Math.round(totals("multi",switched).avgTokens)+
    " 降至 "+Math.round(totals("auto",switched).avgTokens)+"，降幅 "+((1-totals("auto",switched).avgTokens/totals("multi",switched).avgTokens)*100).toFixed(1)+
    "%。全证据通过分别为 "+totals("multi",switched).complete+" 和 "+totals("auto",switched).complete+" 次。",""] : []),
  "两组使用相同地图候选、规划器和复核规则。京津三日两组都执行多 Agent，差异体现生成与运行波动。新请求仍复用原来的城市集合，每种请求每组只有一次运行，不能据此推断线上平均收益。详情见[请求定义](route-cases.ts)和[历史回放](route-results.md)。",
].join("\n");
writeFileSync(resolve(import.meta.dirname,"route-live-results.md"),text+"\n");
console.log(text);
