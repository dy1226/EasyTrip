import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { normalizeTripRequest } from "../../src/contracts/index.ts";
import { assess, aggregate, p95, price, type Saved } from "../../eval/assessment.ts";
import { snapshotMap } from "../../eval/experiment-map.ts";
import type { Poi } from "../../src/ports/index.ts";

const data = (folder:string)=>JSON.parse(readFileSync(new URL("../../eval/"+folder+"/single-city-1d.json",import.meta.url),"utf8"));
const request=normalizeTripRequest(data("cases").request);
const plan=data("fixtures").attempts[0];
plan.days[0].attractions[0].visit_duration=60;
plan.budget={total:0};
const map=snapshotMap({cities:{},routes:{}});
function sample():Saved {
  return {id:"test",name:"test",fingerprint:"",variant:"multi",started:1,model:"test",request,plan,activities:["ready"],
    trace:{duration_ms:123,turns:[{role:"research",input_tokens:10,cache_read_tokens:100,output_tokens:5,
      tools:[],duration_ms:10,submissions:[]},
      ...[null,plan].map(p=>({input_tokens:10,output_tokens:10,tools:["submit_trip_plan"],duration_ms:50,
        submissions:[{plan:p,accepted:!!p}]}))]}};
}
describe("对照实验",()=>{
  it("区分重试、预算修正和证据缺失，计入研究和缓存",async()=>{
    const row=await assess(sample(),map,1);
    expect(row).toMatchObject({verified:0,pois:1,first:false,passed:true,complete:false,repaired:true,
      tokens:155,research:115,cost:price(30,100,25)});
    expect(row.cost).toBeCloseTo(0.000264,8);
    const wrong={...plan,budget:{total:500,total_hotels:500}};
    const run=sample();
    run.trace.turns.splice(1,1);
    expect(await assess(run,map,1,wrong)).toMatchObject({rawPass:false,first:true,passed:true,retried:false});
    expect(await assess({...run,plan:wrong},map,1)).toMatchObject({constraints:true,passed:false,errors:["BUDGET_DETAIL"]});
  });
  it("部分交付不能算成功，零成功分母留空",async()=>{
    const run=sample();
    run.trace.partial_days=[0];
    const row=await assess(run,map,1);
    expect(aggregate([row])).toMatchObject({partial:1,passed:0,complete:0,repaired:0,costPerSuccess:null,tokensPerSuccess:null});
    expect(p95(Array.from({length:24},(_,i)=>24-i))).toBe(23);
    expect(p95([])).toBeNull();
    expect(()=>aggregate([])).toThrow();
  });
  it("相同方向并发查一次，未知结果也复用，离线不补查反向路线",async()=>{
    const a={id:"a"} as Poi,b={id:"b"} as Poi;
    const snapshot={cities:{},routes:{}};
    const routeMinutes=vi.fn(async()=>null);
    const live=snapshotMap(snapshot,{...map,routeMinutes});
    await Promise.all([1,2].map(()=>live.routeMinutes!(a,b,"walking")));
    await live.routeMinutes!(a,b,"walking");
    expect(routeMinutes).toHaveBeenCalledTimes(1);
    expect(Object.keys(snapshot.routes)).toHaveLength(1);
    expect(await snapshotMap(snapshot).routeMinutes!(b,a,"walking")).toBeNull();
  });
});

it("交付的逐任务数据可独立重算三组汇总，配对记录齐全",()=>{
  const data=JSON.parse(readFileSync(new URL("../../eval/phase4-results.json",import.meta.url),"utf8"));
  const keys=new Set<string>();
  for(const summary of data.summary){
    const rows=data.rows.filter((x:Saved)=>x.variant===summary.variant);
    expect(aggregate(rows)).toEqual(expect.objectContaining(Object.fromEntries(
      Object.entries(summary).filter(([key])=>key!=="variant")
    )));
    const ids=rows.map((r:{round:number;id:string})=>r.round+"/"+r.id);
    expect(new Set(ids).size).toBe(data.requests*data.rounds);
    if(!keys.size) for(const id of ids) keys.add(id);
    expect(new Set(ids)).toEqual(keys);
  }
  expect(data.summary.map((s:Saved)=>s.variant)).toEqual(["original","single","multi"]);
});
