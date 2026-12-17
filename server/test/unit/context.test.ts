import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { focusTools, compressTools, historyText, evidenceBudget, plannerMessages } from "../../src/adapters/pi/context.ts";
import { createReadDayTool } from "../../src/adapters/pi/tools/patch-plan.ts";
import { normalizeTripRequest, TripPlanSchema } from "../../src/contracts/index.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

const fixture=(dir:string)=>JSON.parse(readFileSync(new URL("../../eval/"+dir+"/multi-city-2d.json",import.meta.url),"utf8"));
const request=normalizeTripRequest(fixture("cases").request);
const draft=TripPlanSchema.parse(fixture("fixtures").attempts[1]);
function tool(text:string, id="a",toolName="attraction_agent",isError=false):AgentMessage {
  return {role:"toolResult",timestamp:0,toolCallId:id,toolName,content:[{type:"text",text}],isError,details:{}};
}
const rows=Array.from({length:12},(_,i)=>"名称: 博物馆"+i+" | 地址: 中山路 | POI ID: X"+i+" | 城市: 苏州 | 坐标: 120.11,30.22 | 电话: 123456").join("\n");
describe("上下文按需组装",()=>{
  it("动态缩减可选证据，保留整行、编号和坐标，不修改原始输入",()=>{
    const messages=[tool(rows)];
    const low=compressTools(messages,evidenceBudget(4000,4));
    const high=compressTools(messages,evidenceBudget(60000,4));
    expect(JSON.stringify(low)).toContain("POI ID: X0");
    expect(JSON.stringify(low)).toContain("120.11,30.22");
    expect(JSON.stringify(low)).not.toContain("X11");
    expect(JSON.stringify(high)).toContain("X11");
    expect(JSON.stringify(high)).not.toContain("电话");
    expect(messages).toEqual([tool(rows)]);
  });
  it("默认策略保留首次原文，只折叠相同结果，预算紧张时逐行压缩",()=>{
    const xs=[tool(rows),tool(rows,"b"),tool(rows+"不同","c")];
    const focused=focusTools(xs,6000);
    expect(focused[0]).toEqual(xs[0]);
    expect(focused[2]).toEqual(xs[2]);
    expect(JSON.stringify(focused[1])).toContain("不要重复查询");
    expect(JSON.stringify(focusTools(xs,384)[0])).not.toContain("X11");
  });
  it("重复结果保留最后一次，工具调用 ID 不变，天气、错误和陌生工具原样传递",()=>{
    const input=[tool(rows),tool(rows,"b"),tool(rows,"c","weather_agent"),tool(rows,"d","hotel_agent",true),tool(rows,"e","mcp")];
    const result=compressTools(input,5000);
    expect(result[0]).toMatchObject({toolCallId:"a"});
    expect(JSON.stringify(result[0])).toContain("已合并");
    expect(JSON.stringify(result[1])).toContain("X0");
    expect(result.slice(2)).toEqual(input.slice(2));
  });
  it("保留 SDK 语法错误定位，消除重复回显",()=>{
    const msg=tool("Invalid arguments for tool: position 700\nReceived arguments:"+"A".repeat(700)+"BAD"+"Z".repeat(500),"id","submit_trip_plan",true);
    const result=JSON.stringify(compressTools([msg],400));
    expect(result).toContain("position 700");
    expect(result).toContain("BAD");
    expect(result.length).toBeLessThan(600);
  });
  it("旧对话做摘录，新需求留在独立提示中，不拆开 Unicode 字符",()=>{
    const messages=Array.from({length:8},(_,i)=>({role:i%2?"assistant" as const:"user" as const,content:"记录"+i}));
    const text=historyText(messages);
    expect(text).toContain("记录0");
    expect(historyText(messages,70).length).toBeLessThanOrEqual(70);
    expect(text).not.toContain("记录1");
    expect(text).toContain("记录7");
    expect(historyText([{role:"user",content:"🌟".repeat(700)+"结尾"}],100)).toMatch(/…🌟+结尾$/u);
  });
  it("保留后续工具对与需求，不泄漏无关日的正文，全量重提不折叠",()=>{
    const original=structuredClone(draft);
    original.days[0]!.description="无关日正文";
    const ctx={controller:{submitted:null,attempts:1,repairDay:1,draft:original},request,prompt:"不吃辣",remaining:3000};
    const assistant={role:"assistant",content:[]} as unknown as AgentMessage;
    const input:AgentMessage[]=[{role:"user",content:"不吃辣",timestamp:0},assistant,
      tool("局部修复：第二天时间超限","s","submit_trip_plan",true),assistant,tool(rows)];
    const result=plannerMessages(input,ctx);
    expect(result).toHaveLength(3);
    expect(JSON.stringify(result)).toContain("不吃辣");
    expect(JSON.stringify(result)).toContain("无锡示例景点");
    expect(JSON.stringify(result)).not.toContain("无关日正文");
    expect(result[2]).toMatchObject({toolCallId:"a"});
    expect(plannerMessages(input,{...ctx,controller:{...ctx.controller,repairDay:undefined}})).toHaveLength(5);
  });
  it("按索引只读目标日，限制重复读取",async()=>{
    const read=createReadDayTool({plan:draft,applied:0,attempts:0});
    const call=(day_index:number)=>read.execute("x",{day_index},undefined,undefined,{} as never);
    const result=JSON.stringify(await call(1));
    expect(result).toContain("无锡示例景点");
    expect(result).not.toContain("苏州示例景点");
    expect(await call(8)).toMatchObject({isError:true});
    await call(0);
    expect(await call(1)).toMatchObject({terminate:true});
  });
});
