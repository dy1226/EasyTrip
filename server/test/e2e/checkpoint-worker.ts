import { readFileSync, appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { FileCheckpoints } from "../../src/adapters/persistence/checkpoints.ts";
import { JsonlTaskRepository } from "../../src/adapters/persistence/task-repository.ts";
import { PlanTripUseCase } from "../../src/application/plan-trip.ts";
import { TripSupervisor } from "../../src/application/supervisor.ts";
import { MemoryManager, InMemoryStore } from "../../src/application/memory-manager.ts";
import { SystemClock, createLogger } from "../../src/adapters/system.ts";
import { loadConfig } from "../../src/config/index.ts";

const dir=process.argv[2]!;
const config=loadConfig({DATA_DIR:dir});
const tasks=new JsonlTaskRepository(config);
const trace=(label:string)=>appendFileSync(resolve(dir,"calls.txt"),label+"\n");
const fixture=(folder:string)=>JSON.parse(readFileSync(new URL("../../eval/"+folder+"/multi-city-2d.json",import.meta.url),"utf8"));
const agent=new TripSupervisor({
  async run(options) {
    trace("plan:"+options.research?.map(c=>c.candidates[0]?.name).join(",")+":"+options.plannerTokenBudget);
    options.onUsage?.({inputTokens:10,outputTokens:5});
    return {plan:fixture("fixtures").attempts[1],text:"ok"};
  },async dispose(){},
},async ({city,onTurn})=>{
  if(city==="无锡" && process.argv[3]==="crash") process.exit(73);
  trace(city);
  onTurn({duration_ms:1,input_tokens:20,cache_read_tokens:4,output_tokens:3,tools:[],submissions:[]});
  return [{id:city,name:city+"公园",city,district:"",address:"",location:{longitude:120,latitude:31}}];
},{concurrency:1,mode:"multi",timeoutMs:1000,tokenBudget:10000});
const useCase=new PlanTripUseCase({
  tasks,agent,tokenBudget:10000,checkpoints:new FileCheckpoints(dir),publish(){},
  memory:new MemoryManager(new InMemoryStore(),config,new SystemClock(),createLogger("error")),
});
if (process.argv[3]==="boot") {
  const {createApp}=await import("../../src/app.ts");
  const context=await createApp({config});
  context.agent.run=async()=>{ throw Error("不应再请求规划器"); };
  try {
    await context.app.listen({host:"127.0.0.1",port:0});
    for (let i=0; i<100; i++) {
      if ((await tasks.get("boot"))?.status==="completed") break;
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    if ((await tasks.get("boot"))?.status!=="completed") throw Error("未自动恢复");
  } finally {
    await context.close();
  }
} else if(process.argv[3]==="crash") await useCase.submit(fixture("cases").request);
else await Promise.all([useCase.resumeOnStartup(),useCase.resumeOnStartup()]);
