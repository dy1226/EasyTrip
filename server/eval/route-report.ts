import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { decideRoute } from "../src/application/agent-route.ts";
import { aggregate, type Observation } from "./assessment.ts";
import { cases, read } from "./experiment-data.ts";

const data = read<{ rounds: number; requests: number; rows: Observation[] }>(
  resolve(import.meta.dirname, "phase4-results.json"),
);
const budget = 60_000; // 沿用实验参数，不读取部署配置
if (data.requests !== cases.length) throw Error("评测用例数量已改变");
const pairs = cases.flatMap(item => {
  const decision = decideRoute(item.request, budget);
  return Array.from({length:data.rounds}, (_,i)=>{
    function find(variant: "single" | "multi") {
      const rows = data.rows.filter(x=>x.id===item.id && x.variant===variant && x.round===i+1);
      if (rows.length!==1 || rows[0]!.name!==item.name) throw Error("缺失或重复的配对记录 "+item.id);
      return rows[0]!;
    }
    const single=find("single"), multi=find("multi");
    return { single, multi, auto:decision.route==="single" ? single : multi, decision };
  });
});
const modes = ["single","multi","auto"] as const;
const stats = modes.map(mode=>({mode,...aggregate(pairs.map(pair=>pair[mode]))}));
const [,multi,auto] = stats;
const delta = (a:number,b:number)=>((1-a/b)*100).toFixed(1)+"%";
const s = (ms:number)=>(ms/1000).toFixed(1);
const text = [
  "# 自适应 Agent 路由 · 离线配对回放",
  "",
  "使用[第四阶段记录](phase4-results.md)中的单 Agent 和多 Agent 两组，按请求和轮次配对。对 "+cases.length+" 种请求各回放 "+data.rounds+" 轮。路由仅查看城市、天数及每任务 "+budget+" Token 预算，不读取评分来选组。",
  "",
  "| 策略 | 首稿通过 | 最终通过 | 全证据通过 | 已核实景点 | 已知路段 | 平均 Token | 平均秒 | P95 秒 | 合计模型费估算 ¥ |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ...stats.map(x=>"| "+[x.mode,x.rawPass+"/"+x.count,x.passed+"/"+x.count,x.complete+"/"+x.count,
    x.verified+"/"+x.pois,x.timed+"/"+x.routes,Math.round(x.avgTokens),s(x.avgMs),s(x.p95Ms!),x.cost.toFixed(4)].join(" | ")+" |"),
  "",
  "自动模式选择单 Agent "+pairs.filter(p=>p.auto===p.single).length+" 次，多 Agent "+pairs.filter(p=>p.auto===p.multi).length+
    " 次。相对全量多 Agent，平均 Token 降幅 "+delta(auto!.avgTokens,multi!.avgTokens)+"，模型费估算降幅 "+delta(auto!.cost,multi!.cost)+"。",
  "",
  "| 请求 | 执行方式 | 选择依据 | 每城研究配额 |",
  "| --- | --- | --- | --- |",
  ...pairs.filter(p=>p.auto.round===1).map(({auto,decision:d})=>"| "+[auto.name,d.route,d.explanation,d.perCity].join(" | ")+" |"),
  "",
  "每城配额按总预算的 35% 平分，最高 12000 Token。自动模式下单城、两天内短途或每城不足 3000 Token 的请求直接规划。门槛参考此前 36 次研究的平均用量设定。单日重试按单城一天重新决策。",
  "",
  "规则设计和回放共用同一批样本，未使用独立留出集。表中 auto 是历史结果组合，不能作为新请求的线上节省承诺。模型费沿用原记录的估价，路由回放本身没有产生模型费用。全证据通过要求所有景点匹配且日内相邻路段均有耗时，不能证明价格、天气和实际营业情况。不同组生成的景点和路段总数也不同。",
].join("\n");
writeFileSync(resolve(import.meta.dirname,"route-results.md"),text+"\n");
console.log(text);
