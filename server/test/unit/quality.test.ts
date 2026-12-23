import { describe,it,expect } from "vitest";
import { validateTripRequest } from "../../src/domain/itinerary.ts";
import { cases, read } from "../../eval/experiment-data.ts";
import { development, holdout } from "../../eval/suite.ts";
import { controls } from "../../eval/calibration.ts";
import { audit, hash,parseVerdict,stability } from "../../eval/quality.ts";
import { resolve } from "node:path";

describe("第七阶段评测",()=>{
  it("校验32种不同请求，留出城市与开发集隔离",()=>{
    const dev=[...cases,...development], all=[...dev,...holdout];
    expect(dev.length).toBe(24);
    expect(holdout.length).toBe(8);
    expect(new Set(all.map(x=>hash(x.request))).size).toBe(32);
    expect(new Set(all.map(x=>x.id)).size).toBe(32);
    const seen=new Set(dev.flatMap(x=>x.request.cities.map(c=>c.city)));
    for(const x of all) expect(validateTripRequest(x.request)).toEqual([]);
    for(const x of holdout) for(const c of x.request.cities) expect(seen.has(c.city)).toBe(false);
  });
  it("按调用编号匹配乱序响应，防止把提交拒绝算成检索错误",()=>{
    const req=holdout[0]!.request;
    const call=(id:string,city:string,name="hotel_agent")=>({type:"toolCall",name,id,arguments:{city}});
    const result=(id:string,isError=false)=>({role:"toolResult",toolCallId:id,toolName:"hotel_agent",isError});
    const messages=[{role:"assistant",content:[call("1","南京"),call("2","南京"),call("3","上海"),call("4","南京市"),call("5","","submit_trip_plan")]},
      result("2",true),result("3"),result("1")];
    expect(audit(messages,req)).toEqual({total:4,invalid:3,duplicate:1,failed:2,wrongCity:1});
  });
  it("拒绝虚构证据、照抄需求、越界分数和无效 JSON",()=>{
    const data=controls[2]!.data;
    const grade=(score:number,evidence:string)=>parseVerdict(JSON.stringify({score,evidence,reason:"依据日程"}),data);
    expect(grade(2,"湖北省博物馆").score).toBe(2);
    expect(grade(0,"").score).toBe(0);
    expect(()=>grade(2,"故宫")).toThrow();
    expect(()=>grade(2,data.goal)).toThrow();
    expect(()=>grade(3,"湖北省博物馆")).toThrow();
    expect(()=>parseVerdict("bad",data)).toThrow();
  });
  it("配对计数，缺失与重复轮次显式报错",()=>{
    const x={id:"one",round:1,tokens:100,passed:true,complete:true};
    expect(()=>stability([x])).toThrow();
    expect(()=>stability([x,x])).toThrow();
    expect(stability([x,{...x,round:2,complete:false,tokens:130}])).toEqual({count:1,both:1,completeBoth:0,flips:1,meanTokenGap:30});
  });
  it("公开指标中每个留出请求都有两条记录",()=>{
    const {rows}=read<{rows:Parameters<typeof stability>[0]}>(resolve(import.meta.dirname,"../../eval/phase7-test.json"));
    expect(stability(rows).count).toBe(holdout.length);
    expect(new Set(rows.map(r=>r.id))).toEqual(new Set(holdout.map(r=>r.id)));
  });
});
