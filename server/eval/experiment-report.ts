import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { writeFileSync, readFileSync, readdirSync } from "node:fs";
import { read, save, cases, root, variants, type Variant } from "./experiment-data.ts";
import { snapshotMap, type Snapshot } from "./experiment-map.ts";
import { aggregate, assess, type Saved, type Observation } from "./assessment.ts";

const dir = import.meta.dirname;
const rounds = Number(process.argv.find(a=>a.startsWith("--rounds="))?.split("=")[1] ?? 3);
if (![1,2,3].includes(rounds)) throw Error("轮数应为 1、2、3");
const folder = (r:number)=> r===1 ? root : root+"-r"+r;
const snapshot = read<Snapshot>(resolve(folder(rounds),"map.json"));
const hash = (value: unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fingerprint = hash(snapshot.cities);
const map = snapshotMap(snapshot);
const rows: Observation[] = [];
const model = "deepseek-flash";
const dates = new Set<string>();
for (let r=1;r<=rounds;r++) {
  const prev = read<Snapshot>(resolve(folder(r),"map.json"));
  if (hash(prev.cities)!==fingerprint || Object.entries(prev.routes).some(([k,v])=>snapshot.routes[k]!==v))
    throw Error("地图快照不一致");
  for (const item of cases) for (const variant of variants) {
    const path=resolve(folder(r),item.id+"."+variant+".json");
    const run=read<Saved & {round:number}>(path);
    if((run.round??1)!==r || run.id!==item.id || run.variant!==variant || run.model!==model ||
       run.fingerprint!==fingerprint || hash(run.request)!==hash(item.request) || run.name!==item.name ||
       !Number.isFinite(run.trace.duration_ms)) throw Error("记录不匹配 "+path);
    dates.add(new Date(run.started+8*3600000).toISOString().slice(0,10));
    // 工具记录含重算后的预算。另从原始会话提取首次入参，避免把后处理归因于模型。
    let raw: unknown;
    if (run.trace.turns.some(t=>t.submissions.length)) {
      const sessions=resolve(folder(r),"runtime",item.id,variant,"sessions");
      const files=readdirSync(sessions).filter(f=>f.endsWith(".jsonl"));
      if(files.length!==1) throw Error("无法唯一定位规划会话 "+path);
      for (const line of readFileSync(resolve(sessions,files[0]!),"utf8").trim().split("\n")) {
        const m=JSON.parse(line).message;
        if(m?.role!=="assistant") continue;
        const call=m.content.find((c:{type:string;name:string})=>c.type==="toolCall" && c.name==="submit_trip_plan");
        if(call) {raw=call.arguments; break;}
      }
      if(raw===undefined) throw Error("缺少首次提交 "+path);
    }
    rows.push(await assess(run,map,r,raw));
  }
}
const group = (v:Variant)=>rows.filter(x=>x.variant===v);
const summary = variants.map(v=>({variant:v,...aggregate(group(v))}));
const result = {dates:[...dates],model,rounds,requests:cases.length,fingerprint,mapHash:hash(snapshot),
  cities:Object.keys(snapshot.cities).length,segments:Object.keys(snapshot.routes).length,summary,rows};
save(resolve(dir,"phase4-results.json"),result);
const labels = {auto:"自动路由",original:"原版",single:"单 Agent + 核验",multi:"多 Agent + 核验"};
const table = (heads:string[], cells:(string|number)[][])=>[heads, heads.map(()=>"---"), ...cells]
  .map(row=>"| "+row.join(" | ")+" |").join("\n");
const rate = (n:number,d:number)=> d ? n+"/"+d+" ("+(100*n/d).toFixed(1)+"%)" : "—";
const secs = (n:number)=> (n/1000).toFixed(1);
const text = [
  "# EasyTrip · 第四阶段对照评测",
  result.dates.join("、")+" · "+model+" · "+cases.length+" 种请求 × "+rounds+" 轮 × 3 组，共 "+rows.length+" 次运行。每轮轮换发起顺序。同一请求的重复观测不代表独立用户。",
  "## 哪些结果可以交付",
  table(["方案","完整返回","原始首稿","首次处理后","最终通过","约束通过¹","全证据通过²","重试后通过 / 重试","部分交付"],
    summary.map(s=>[labels[s.variant],s.delivered,rate(s.rawPass,s.count),rate(s.first,s.count),rate(s.passed,s.count),rate(s.constraints,s.count),
      rate(s.complete,s.count),rate(s.repaired,s.retried),s.partial])),
  "原始首稿取自 Pi 会话的首次工具调用参数，首次处理后取自工具记录（新版含预算重算），最终按实际交付物判分。重试只统计首次被拒且后续回合再次提交。预算自动重算也会改变结果，首末差值不能全部归功于模型修复。",
  "¹ 约束通过仅豁免声明总价与按明细重算相差超过 1 元或总价缺失的问题，仍检查预算上限等硬约束。新版自动重算，原版保留原值。² 全证据通过要求最终通过，且全部景点和日内相邻路段均有证据。未知允许交付，不等同于证实。未验证营业时间、天气、实际价格与跨城交通。",
  "## 证据覆盖与开销",
  table(["方案","已核实景点","已知路段","平均 / P95 秒","平均 Token","每成功任务 Token","模型费估算 ¥","每成功任务 ¥"],
    summary.map(s=>[labels[s.variant],rate(s.verified,s.pois),rate(s.timed,s.routes),secs(s.avgMs)+" / "+secs(s.p95Ms!),
      Math.round(s.avgTokens),s.tokensPerSuccess?.toFixed(0)??"—",s.cost.toFixed(4),s.costPerSuccess?.toFixed(4)??"—"])),
  "证据覆盖按完整返回中的景点和路段次数汇总。每成功任务用全组投入除以最终通过数。Token 含缓存读取及研究会话。总模型费约 ¥"+summary.reduce((n,s)=>n+s.cost,0).toFixed(4)+"，按 [DeepSeek 高峰价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) 每百万未缓存输入、缓存读取、输出分别 ¥2 / ¥0.04 / ¥8 估算，不含地图费，以账单为准。",
  "## 多 Agent 的额外投入",
  "多 Agent 共完成 "+summary[2]!.workers+" 个城市研究会话，其中 "+summary[2]!.fallback+" 个未就绪。研究消耗 "+summary[2]!.research+" Token。相对单 Agent，平均 Token 变化 "+((summary[2]!.avgTokens/summary[1]!.avgTokens-1)*100).toFixed(1)+"%，平均模型费变化 "+((summary[2]!.cost/summary[1]!.cost-1)*100).toFixed(1)+"%。",
  "按同一请求和轮次配对，比较全证据通过结果。"+[1,0,-1].map((delta,i)=>["仅多 Agent 通过","两组相同","仅单 Agent 通过"][i]+" "+group("single").filter((x,j)=>Number(group("multi")[j]!.complete)-Number(x.complete)===delta).length+" 次").join("，")+"。各组实际生成的景点和路段数量不同。",
  "## 按用例复盘",
  table(["请求",...variants.map(v=>labels[v]+" · 最终 / 全证据")],cases.map(c=>[c.name,...variants.map(v=>{
    const s=aggregate(group(v).filter(x=>x.id===c.id));return s.passed+" / "+s.complete;
  })])),
  "每格两个计数的分母均为 "+rounds+"。下表按轮记录最终通过数。",
  table(["轮次",...variants.map(v=>labels[v])],Array.from({length:rounds},(_,i)=>[i+1,...variants.map(v=>group(v).filter(x=>x.round===i+1 && x.passed).length)])),
  "## 失败与重试",
  table(["轮次","请求","方案","首次处理后问题","提交次数","最终问题"],rows.filter(x=>x.retried||!x.passed||!x.first)
    .map(x=>[x.round,x.name,labels[x.variant],x.attempts[0]?.errors.join(", ")||"—",x.attempts.length,x.errors.join(", ")||"通过"])),
  "## 实验边界",
  "原版取自 4506bf6，已有基础校验及重试。单 Agent 使用当前 Planner，多 Agent 增加按城市并行研究，二者共用核验器。独立会话关闭业务缓存，最多并发 6 个任务。P95 取向上取整的顺序统计量，包含按需路线查询，原版事后补查不计时。缓存预热和服务波动会影响时延。",
  result.cities+" 个城市使用相同高德候选，"+result.segments+" 条有向路线按起终点和方式首次查询后复用。统一评分移除原有核验标签，在最终只读快照上复核。候选集限制了搜索空间，覆盖率不能外推为线上真实性。详细数据见 [逐任务记录](phase4-results.json)。"
].join("\n\n");
writeFileSync(resolve(dir,"phase4-results.md"),text+"\n");
const template = readFileSync(resolve(dir,"demo.template.html"),"utf8");
writeFileSync(resolve(dir,"phase4-demo.html"), template.replace("/*RESULT*/",()=>JSON.stringify(result).replaceAll("<","\\u003c")));
console.table(summary);
