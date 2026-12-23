import { controls } from "./calibration.ts";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createModelRuntime } from "../src/adapters/pi/model-runtime.ts";
import { TripPlanSchema } from "../src/contracts/index.ts";
import { root, settings, read, save, fileOf, cases } from "./experiment-data.ts";
import type { Saved } from "./assessment.ts";
import { hash, judgeData, parseVerdict, rubric } from "./quality.ts";
import { selectSuite } from "./suite.ts";

const suite=selectSuite(cases);
if(!suite || !process.argv.includes("--paid")) throw Error("选择独立套件并显式指定 --paid");
const config=settings(), s=config.settings;
if(!s.openai_api_key || new URL(s.openai_base_url).origin!=="https://api.deepseek.com" ||
   (s.planner_model_id||s.openai_model)!=="deepseek-flash") throw Error("仅允许官方 deepseek-flash");
const {planner,runtime}=await createModelRuntime(config);
const queue:{key:string;data:ReturnType<typeof judgeData>}[]=[];
if(process.argv.includes("--controls")) queue.push(...controls);
else for(const item of suite) for(const round of [1,2]){
    const key=item.id+"-r"+round;
    const file=fileOf(key,"auto");
    if(!existsSync(file)) throw Error("缺少规划记录 "+key);
    const run=read<Saved & {round:number}>(file);
    if(hash(run.request)!==hash(item.request) || run.round!==round || run.id!==item.id) throw Error("请求不一致 "+key);
    const parsed=TripPlanSchema.safeParse(run.plan);
    if(!parsed.success || run.trace.failure || run.trace.partial_days?.length) continue;
    queue.push({key,data:judgeData(item.request,parsed.data)});
}
async function worker() {
  for(let task=queue.shift();task;task=queue.shift()){
    const {key,data}=task;
    const fingerprint=hash([rubric,data,planner.id]);
    const path=resolve(root,key+".judge.json");
    if(existsSync(path)){
      const cached=read<{fingerprint:string;verdict:unknown}>(path);
      if(cached.fingerprint!==fingerprint) throw Error("评审输入变化，请更换批次");
      if (!cached.verdict) process.exitCode=1;
      continue;
    }
    try {
      const response=await runtime.completeSimple(planner,{
        systemPrompt:rubric,messages:[{role:"user",content:[{type:"text",text:JSON.stringify(data)}],timestamp:Date.now()}],
      },{maxTokens:420,temperature:0,signal:AbortSignal.timeout(45000)});
      const output=response.content.filter(c=>c.type==="text").map(c=>c.text).join("");
      const usage=response.usage;
      const tokens=usage.input+usage.cacheRead+usage.output;
      let verdict=null;
      try { verdict=parseVerdict(output,data); } catch { process.exitCode=1; }
      save(path,{fingerprint,tokens,verdict});
      console.log(key,verdict?.score??"无有效证据",tokens);
    } catch {
      console.error(key,"评审调用失败");
      process.exitCode=1;
    }
  }
}
await Promise.all(Array.from({length:3},worker));
