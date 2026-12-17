import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config/index.ts";
import { PiAgentRunner } from "../src/adapters/pi/agent-runner.ts";
import { AmapPoiSearchProvider } from "../src/adapters/browser/browser-search.ts";
import { createLogger, SystemClock } from "../src/adapters/system.ts";
import { read, cases } from "./experiment-data.ts";
import { snapshotMap } from "./experiment-map.ts";
import type { TripPlan } from "../src/contracts/index.ts";

// 固定返回同一份错误草稿和同一份修正。只计量 SDK 实际发出的 messages 字符数，不调用外部服务。
const id="three-city-5d";
const {request}=cases.find(c=>c.id===id)!;
const plan=read<{attempts:TripPlan[]}>(resolve(import.meta.dirname,"fixtures",id+".json")).attempts[0]!;
const wrong=structuredClone(plan);
wrong.days[3]!.city="秦皇岛";
const repair={...plan,days:[plan.days[3]]};
async function replay(mode:"full"|"focused") {
  const payloads:string[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const chunk of req) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString());
    payloads.push(JSON.stringify(body.messages));
    const args=payloads.length===1?wrong:repair;
    const delta={role:"assistant",tool_calls:[{index:0,id:"call_"+payloads.length,type:"function",
      function:{name:"submit_trip_plan",arguments:JSON.stringify(args)}}]};
    res.writeHead(200,{"Content-Type":"text/event-stream"});
    for(const chunk of [{delta,finish_reason:null},{delta:{},finish_reason:"tool_calls"}])
      res.write("data: "+JSON.stringify({id:"fixture",model:"fixture",choices:[{index:0,...chunk}]})+"\n\n");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  try {
    const address=server.address();
    assert(address && typeof address!=="string");
    const config=loadConfig({DATA_DIR:mkdtempSync(resolve(tmpdir(),"easytrip-replay-")),
      LLM_BASE_URL:"http://127.0.0.1:"+address.port+"/v1",LLM_API_KEY:"fixture",LLM_MODEL_ID:"fixture",TRIP_CONTEXT_MODE:mode});
    const map=snapshotMap({cities:{},routes:{}});
    const runner=new PiAgentRunner({config,map,content:new AmapPoiSearchProvider(map),
      cache:{async get(){return null;},async set(){}},clock:new SystemClock(),logger:createLogger("error")});
    const result=await runner.run({request,taskId:"replay",signal:AbortSignal.timeout(15000)});
    await runner.dispose();
    assert.equal(payloads.length,2);
    assert(payloads[1]!.includes("CITY"));
    assert.equal(result.plan?.days[3]?.city,"天津");
    return {plan:result.plan,chars:payloads.map(s=>Array.from(s).length)};
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
const full=await replay("full"), focused=await replay("focused");
assert.deepEqual(full.plan,focused.plan);
assert.equal(full.chars[0],focused.chars[0]);
assert(focused.chars[1]!<full.chars[1]!);
console.log("首次与修复请求 messages 字符数", {full:full.chars,focused:focused.chars});
console.log("修复请求缩短 "+((1-focused.chars[1]!/full.chars[1]!)*100).toFixed(1)+"%，最终计划一致");
