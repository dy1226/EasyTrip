import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assess, aggregate, type Saved } from "./assessment.ts";
import { cases, read, snapshotPath, fileOf, save } from "./experiment-data.ts";
import { snapshotMap, type Snapshot } from "./experiment-map.ts";
import { decideRoute } from "../src/application/agent-route.ts";

const modes = ["full","compact","focused"] as const;
const snapshot=read<Snapshot>(snapshotPath);
const hash=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fingerprint=hash(snapshot.cities);
const map=snapshotMap(snapshot);
const observations: {
  mode: typeof modes[number]; route: "single" | "multi"; hotels:number; turns:number;
  row: Awaited<ReturnType<typeof assess>>;
}[]=[];
const dates=new Set<string>();
for(const item of cases) for(const mode of modes) {
  const run=read<Saved & {contextMode:string;round:number}>(fileOf(item.id,mode));
  if(run.id!==item.id || run.name!==item.name || run.contextMode!==mode || run.variant!=="auto" ||
    run.model!=="deepseek-flash" || run.round!==1 || run.fingerprint!==fingerprint ||
    !isDeepStrictEqual(run.request,JSON.parse(JSON.stringify(item.request))))
    throw Error("实验条件不一致 "+item.id+" "+mode);
  const route=decideRoute(item.request,60_000);
  if(!run.trace.failure && run.activities.length!==(route.route==="multi"?route.cities.size:0))
    throw Error("路由不一致 "+item.id);
  dates.add(new Date(run.started+8*3600000).toISOString().slice(0,10));
  const row=await assess(run,map,1);
  const hotels=run.trace.turns.flatMap(t=>t.tools).filter(n=>n==="hotel_agent").length;
  observations.push({mode,route:route.route,hotels,turns:run.trace.turns.length,row});
}
const totals=modes.map(mode=>{
  const xs=observations.filter(x=>x.mode===mode);
  const s=aggregate(xs.map(x=>x.row));
  return {mode,...s,hotels:xs.reduce((n,x)=>n+x.hotels,0),turns:xs.reduce((n,x)=>n+x.turns,0)};
});
const base=totals[0]!;
const change=(n:number,ref:number)=>ref ? ((n/ref-1)*100).toFixed(1)+"%" : "—";
const results=[
  "# EasyTrip 第五阶段上下文对照实验",
  "",
  [...dates].join("、")+" 使用 deepseek-flash，"+cases.length+" 种请求各运行三种模式，共 "+observations.length+" 次规划。沿用相同的高德城市候选、自动路由和 60,000 Token 任务预算。full 和 compact 交替发起，focused 根据首轮结果调整后另跑。每种组合只测一次。",
  "",
  "| 模式 | 平均输入含缓存 | 平均输出 | 平均总 Token | 相对 full | 平均耗时（秒） | 工具调用 | 酒店查询 | 模型回合 |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ...totals.map(t=>"| "+[t.mode,Math.round((t.input+t.cached)/t.count),Math.round(t.output/t.count),Math.round(t.avgTokens),
    change(t.avgTokens,base.avgTokens),(t.avgMs/1000).toFixed(1),t.tools,t.hotels,t.turns].join(" | ")+" |"),
  "",
  "| 模式 | 首次工具处理后通过 | 最终通过 | 全证据通过 | 已核实景点 | 已知路段 | 重试后通过 / 重试 | 部分交付 |",
  "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ...totals.map(t=>"| "+[t.mode,t.first+"/"+t.count,t.passed+"/"+t.count,t.complete+"/"+t.count,t.verified+"/"+t.pois,
    t.timed+"/"+t.routes,t.retried?t.repaired+"/"+t.retried:"—",t.partial].join(" | ")+" |"),
  "",
  "按第四阶段的固定估价口径（非实际账单），各组模型费分别为 "+totals.map(t=>t.mode+" ¥"+t.cost.toFixed(4)).join("、")+"。缓存读取和输出的单价不同，总 Token 降低时费用仍可能增加。详见[估价口径](phase4-results.md)。",
  "",
  "## 逐请求结果",
  "",
  "每格依次为总 Token、酒店查询次数和最终状态。全证据要求合规且全部景点匹配、日内路段都有耗时。待确认表示合规交付但证据不全。",
  "",
  "| 请求 | 路由 | full | compact | focused |",
  "| --- | --- | --- | --- | --- |",
  ...cases.map(item=>{
    const xs=observations.filter(x=>x.row.id===item.id);
    return "| "+[item.name,xs[0]!.route,...xs.map(({row:r,hotels})=>[r.tokens,hotels,r.complete?"全证据":r.passed?"待确认":r.errors.join(",")].join(" / "))].join(" | ")+" |";
  }),
  "",
  "## 如何解释",
  "",
  "full 沿用完整输入。compact 主动缩短景点和酒店候选，压缩研究资料并移除重复项。focused 优先保留首次结果，折叠重复工具响应，证据量超过动态额度时再裁剪。后两组支持按日修复。自动评测只覆盖新建行程，不包含聊天与用户手动重试。",
  "",
  "一次响应短并不保证整个任务省 Token。每轮必须重新读取已有上下文，重复补查和再次提交都会增加输入。表中包含研究、规划、缓存读取和输出。首次通过按提交工具处理后的记录复核。所有最终结果在同一份只读路线快照上重新判分。",
  "",
  "三组实际生成的行程不同，路线首次查询有缓存差异。focused 是事后调整，同一批请求上的复测不能证明线上收益。模型回合数包括城市研究，工具调用按调用次数统计。",
].join("\n");
const dir=import.meta.dirname;
writeFileSync(resolve(dir,"phase5-results.md"),results+"\n");
// 不把评测中没有读取的原始首稿指标、计价估计或会话原文写入公开数据。
save(resolve(dir,"phase5-results.json"),{model:"deepseek-flash",dates:[...dates],fingerprint,mapHash:hash(snapshot),
  rows:observations.map(({mode,route,hotels,turns,row:r})=>({
    mode,route,hotels,turns,id:r.id,ms:r.ms,input:r.input,cached:r.cached,output:r.output,research:r.research,tokens:r.tokens,
    tools:r.tools,attempts:r.attempts,first:r.first,passed:r.passed,complete:r.complete,partial:r.partial,retried:r.retried,
    verified:r.verified,pois:r.pois,timed:r.timed,routes:r.routes,errors:r.errors,
  }))});
console.log(results);
