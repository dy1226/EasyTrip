import { describe, expect, it, vi } from "vitest";
import { normalizeTripRequest } from "../../src/contracts/index.ts";
import { loadConfig } from "../../src/config/index.ts";
import { decideRoute } from "../../src/application/agent-route.ts";
import { TripSupervisor } from "../../src/application/supervisor.ts";
import { runWithTracer } from "../../src/adapters/observability/context.ts";
import { createTracer, type SpanRecord } from "../../src/adapters/observability/tracer.ts";
import { SystemClock } from "../../src/adapters/system.ts";
import type { AgentRunnerOptions } from "../../src/ports/index.ts";

const trip = (...cities:string[]) => normalizeTripRequest({
  cities:cities.map(city=>({city,days:1})), travel_days:cities.length,
  start_date:"2026-10-01", end_date:"2026-10-0"+cities.length, preferences:[],
  transportation:"自驾", accommodation:"酒店",
});
const long = trip("南京","南京","苏州");

describe("自适应路由",()=>{
  it("按去重城市数、天数和单城可分配的配额决策",()=>{
    expect(decideRoute(trip("南京","南京","南京"),60000).reason).toBe("one_city");
    expect(decideRoute(trip("南京","苏州"),60000).reason).toBe("short_trip");
    expect(decideRoute(long,17142)).toMatchObject({route:"single",perCity:2999,reason:"low_budget"});
    expect(decideRoute(long,17143)).toMatchObject({route:"multi",perCity:3000,reason:"multi_city"});
    expect(decideRoute(long,400000).perCity).toBe(12000);
  });
  it("支持显式指定，旧开关优先，拒绝拼写错误",()=>{
    expect(loadConfig({}).agentMode).toBe("auto");
    expect(loadConfig({TRIP_SINGLE_AGENT:"1",TRIP_AGENT_MODE:"multi"}).agentMode).toBe("single");
    expect(()=>loadConfig({TRIP_AGENT_MODE:"typo"})).toThrow();
    expect(decideRoute(long,60000,"single").route).toBe("single");
    expect(decideRoute(trip("南京"),500,"multi").route).toBe("multi");
  });
  it("同一实例并发执行不同策略，活动及追踪记录原因，独立计算用量", async()=>{
    const research=vi.fn(async()=>[]);
    const run=vi.fn(async(o:AgentRunnerOptions)=>{
      o.onUsage?.({inputTokens:15,outputTokens:7});
      return {plan:null,text:"ok"};
    });
    const supervisor=new TripSupervisor({run,async dispose(){}},research,{tokenBudget:60000,timeoutMs:500,concurrency:3});
    const spans:SpanRecord[]=[];
    const tracer=createTracer({clock:new SystemClock(),sink:r=>spans.push(r)});
    const onActivity=vi.fn();
    const [a,b]=await runWithTracer(tracer,()=>Promise.all([
      supervisor.run({taskId:"a",request:long}),
      supervisor.run({taskId:"b",request:trip("南京"),onActivity}),
    ]));
    expect(research).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.find(([o])=>o.taskId==="b")![0].research).toBeUndefined();
    expect(run.mock.calls.find(([o])=>o.taskId==="a")![0].research?.map(r=>[r.city,r.days])).toEqual([["南京",2],["苏州",1]]);
    expect(a.usage).toEqual({inputTokens:15,outputTokens:7});
    expect(b.usage).toEqual(a.usage);
    expect(onActivity).toHaveBeenCalledWith(expect.objectContaining({tool:"agent_route",phase:"end",summary:"单城行程"}));
    expect(spans.filter(s=>s.name==="agent.route").map(s=>s.attrs.reason)).toEqual(["multi_city","one_city"]);
  });
  it("取消不发起研究或规划，单 Agent 同样执行预算保护", async()=>{
    const research=vi.fn(async()=>[]);
    const run=vi.fn(async(o:AgentRunnerOptions)=>{
      o.onUsage?.({inputTokens:999,outputTokens:10});
      return {plan:null,text:"ok"};
    });
    const agent=new TripSupervisor({run,async dispose(){}},research,{tokenBudget:1000,timeoutMs:500,concurrency:3});
    await expect(agent.run({taskId:"1",request:long,signal:AbortSignal.abort()})).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    await expect(agent.run({taskId:"2",request:long})).rejects.toThrow("预算");
    expect(research).not.toHaveBeenCalled();
  });
});
