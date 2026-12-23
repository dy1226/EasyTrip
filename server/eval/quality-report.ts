import { controls } from "./calibration.ts";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { cases, fileOf, read, root, save, snapshotPath } from "./experiment-data.ts";
import { selectSuite, holdout } from "./suite.ts";
import { aggregate, assess, type Saved } from "./assessment.ts";
import { snapshotMap, type Snapshot } from "./experiment-map.ts";
import { audit, hash, judgeData, parseVerdict, rubric, stability } from "./quality.ts";
import { TripPlanSchema } from "../src/contracts/index.ts";

const suite=selectSuite(cases);
if(!suite) throw Error("指定 --suite=dev 或 --suite=test");
const snapshot=read<Snapshot>(snapshotPath);
const map=snapshotMap(snapshot);
const fingerprint=hash(snapshot.cities);
type Row=Pick<Awaited<ReturnType<typeof assess>>, "id"|"round"|"passed"|"complete"|"tokens"|"rawPass"|"errors"|"verified"|"pois"|"timed"|"routes"|"ms"> & {
  tools:ReturnType<typeof audit>; judgeTokens:number; verdict:ReturnType<typeof parseVerdict>|null;
};
const rows:Row[]=[];
const scores=[];
const dates=new Set<string>();
for(const item of suite) for(const round of [1,2]){
  const key=item.id+"-r"+round;
  const run=read<Saved & {round:number;contextMode:string}>(fileOf(key,"auto"));
  if(run.fingerprint!==fingerprint || run.id!==item.id || run.round!==round || run.model!=="deepseek-flash" ||
     run.variant!=="auto" || run.contextMode!=="focused" || hash(run.request)!==hash(item.request))
    throw Error("实验条件不一致 "+key);
  dates.add(new Date(run.started+28800000).toISOString().slice(0,10));
  const dir=resolve(root,"runtime",key,"auto","sessions");
  const files=existsSync(dir)?readdirSync(dir).filter(f=>f.endsWith(".jsonl")):[];
  if(files.length>1 || (!files.length&&!run.trace.failure)) throw Error("无法唯一定位会话 "+key);
  const messages=files.length?readFileSync(resolve(dir,files[0]!),"utf8").trim().split("\n")
    .map(line=>JSON.parse(line).message).filter(Boolean):[];
  const tools=audit(messages,item.request);
  const retrieved=run.trace.turns.filter(t=>t.role==="planner").flatMap(t=>t.tools).filter(t=>t!=="submit_trip_plan");
  if(retrieved.length!==tools.total) throw Error("调用数量与会话不一致 "+key);
  const raw=messages.filter(m=>m.role==="assistant").flatMap(m=>m.content)
    .find(c=>c.type==="toolCall" && c.name==="submit_trip_plan");
  const score=await assess(run,map,round,raw?.arguments);
  scores.push(score);
  let verdict=null,judgeTokens=0;
  const path=resolve(root,key+".judge.json");
  if(score.delivered && existsSync(path)){
    const data=judgeData(item.request,TripPlanSchema.parse(run.plan));
    const cached=read<{fingerprint:string;tokens:number;verdict:unknown}>(path);
    if(cached.fingerprint!==hash([rubric,data,run.model])) throw Error("评审过期 "+key);
    judgeTokens=cached.tokens;
    if(cached.verdict) verdict=parseVerdict(JSON.stringify(cached.verdict),data);
  }
  const {id,passed,complete,tokens,rawPass,errors,verified,pois,timed,routes,ms}=score;
  rows.push({id,round,passed,complete,tokens,rawPass,errors,verified,pois,timed,routes,ms,tools,judgeTokens,verdict});
}
const s=aggregate(scores), pair=stability(rows);
const total=(key:keyof ReturnType<typeof audit>)=>rows.reduce((n,r)=>n+r.tools[key],0);
const rate=(x:number,n:number)=>n?x+"/"+n+"（"+(100*x/n).toFixed(1)+"%）":"无样本";
const valid=rows.flatMap(r=>r.verdict?[r.verdict.score]:[]);
const stem=suite===holdout?"phase7-test":"phase7-dev";
const calibration=controls.flatMap(({key,expected,data})=>{
  const path=resolve(root,key+".judge.json");
  if(!existsSync(path)) return [];
  const cached=read<{fingerprint:string;tokens:number;verdict:unknown}>(path);
  if(cached.fingerprint!==hash([rubric,data,"deepseek-flash"])) throw Error("校准评审输入改变");
  return [{key,expected,tokens:cached.tokens,actual:cached.verdict?parseVerdict(JSON.stringify(cached.verdict),data).score:null}];
});
const lines=[
  "# EasyTrip 第七阶段评测"+(suite===holdout?"（城市留出集）":"（开发集）"),"",
  [...dates].join("、")+" 使用 deepseek-flash、自动路由、按需上下文。"+suite.length+" 种请求各两轮，城市候选固定，路线按需补查后统一复核。","",
  "| 指标 | 结果 |","| --- | --- |",
  ...[
    ["模型首稿通过",rate(s.rawPass,s.count)],["最终通过",rate(s.passed,s.count)],["全证据通过",rate(s.complete,s.count)],
    ["已核实景点",rate(s.verified,s.pois)],["已知路段耗时",rate(s.timed,s.routes)],
    ["两轮均最终通过的请求",rate(pair.both,pair.count)],["两轮均全证据通过的请求",rate(pair.completeBoth,pair.count)],
    ["全证据判定发生变化的请求",rate(pair.flips,pair.count)],
    ["平均规划 Token / 两轮平均绝对差",Math.round(s.avgTokens)+" / "+Math.round(pair.meanTokenGap!)],
    ["规划 P95 秒",(s.p95Ms!/1000).toFixed(1)],
    ["规划器检索调用合规",rate(total("total")-total("invalid"),total("total"))],
    ["其中错城调用 / 错误或缺失响应",total("wrongCity")+" / "+total("failed")],
    ["同任务同参数重复调用",rate(total("duplicate"),total("total"))],
    ["有效偏好评分覆盖",rate(valid.length,s.count)],["明确满足偏好（有效评分中）",rate(valid.filter(v=>v===2).length,valid.length)],
    ["偏好平均分（满分 2）",valid.length?(valid.reduce((n,v)=>n+v,0)/valid.length).toFixed(2):"未评分"],
    ["评审单独消耗 Token",rows.reduce((n,r)=>n+r.judgeTokens,0)],
  ].map(([a,b])=>"| "+a+" | "+b+" |"),
  "","## 逐项复核","","两轮状态依次列出。待确认表示通过硬约束但地图证据不完整。偏好按 0 至 2 分记录，缺失不计零分。","",
  "| 请求 | 目标 | 交付状态 | 偏好评分 | 两轮 Token |","| --- | --- | --- | --- | --- |",
];
for(const item of suite){
  const xs=rows.filter(r=>r.id===item.id);
  lines.push("| "+[item.name.replace(/(\d)/g,"$1天"),item.request.free_text_input||item.request.preferences.join("、"),
    xs.map(x=>x.complete?"全证据":x.passed?"待确认":x.errors.join(",")).join(" / "),
    xs.map(x=>x.verdict?.score??"缺失").join(" / "),xs.map(x=>x.tokens).join(" / ")].join(" | ")+" |");
}
lines.push("","工具合规仅检查规划器的景点、酒店和天气工具名称、请求城市、对应响应及错误标志。重复计数不等于浪费。研究会话未纳入，提交工具按行程规则另计。","",
  "评审只读取目标和日程摘要，正分需引用行程原文。生成与评审使用同一模型，可能存在偏差，原文匹配无法证明语义正确。两轮观测不足以推断线上成功率。详见[逐次评分](./"+stem+".json)。");
if(calibration.length) lines.push("","## 评审校准","",
  "对[预设对照样本](calibration.ts)隐藏期望标签，分别提供无关、部分满足和完全满足的日程。"+
  calibration.filter(x=>x.actual===x.expected).length+"/"+controls.length+" 项与预设分数一致。校准单独消耗 "+
  calibration.reduce((n,x)=>n+x.tokens,0)+" Token，不计入规划与留出集评分。合成对照只能检查明显差异，不能替代人工盲评。");
save(resolve(import.meta.dirname,stem+".json"),{calibration,dates:[...dates],fingerprint,mapHash:hash(snapshot),rubricHash:hash(rubric),rows});
writeFileSync(resolve(import.meta.dirname,stem+".md"),lines.join("\n")+"\n");
console.log(lines.join("\n"));
