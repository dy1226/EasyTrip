import { it,expect,vi } from "vitest";
import { mkdtempSync,readFileSync,appendFileSync,writeFileSync,readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { FileCheckpoints } from "../../src/adapters/persistence/checkpoints.ts";
import { JsonlTaskRepository } from "../../src/adapters/persistence/task-repository.ts";
import { PlanTripUseCase } from "../../src/application/plan-trip.ts";
import { initialState } from "../../src/application/checkpoint.ts";
import { MemoryManager, InMemoryStore } from "../../src/application/memory-manager.ts";
import { SystemClock, createLogger } from "../../src/adapters/system.ts";
import { loadConfig } from "../../src/config/index.ts";
import { normalizeTripRequest } from "../../src/contracts/index.ts";

const temp=()=>mkdtempSync(join(tmpdir(),"easytrip-checkpoint-"));
const fixture=(folder:string)=>JSON.parse(readFileSync(new URL("../../eval/"+folder+"/multi-city-2d.json",import.meta.url),"utf8"));
const request=normalizeTripRequest(fixture("cases").request);
const plan=fixture("fixtures").attempts[1];
function setup(dir=temp()) {
  const config=loadConfig({DATA_DIR:dir});
  const tasks=new JsonlTaskRepository(config);
  const checkpoints=new FileCheckpoints(dir);
  const run=vi.fn(async()=>({plan,text:"ok"}));
  const deps={tasks,checkpoints,agent:{run,async dispose(){}},tokenBudget:10000,publish(){},
    memory:new MemoryManager(new InMemoryStore(),config,new SystemClock(),createLogger("error"))};
  return {dir,tasks,checkpoints,run,deps,useCase:new PlanTripUseCase(deps)};
}

it("真实进程在第二城前退出，重启只补第二城，第三次启动不重复规划",async()=>{
  const dir=temp();
  function worker(mode:string,code:number) {
    const r=spawnSync(process.execPath,["--import","tsx",fileURLToPath(new URL("./checkpoint-worker.ts",import.meta.url)),dir,mode],
      {encoding:"utf8",windowsHide:true,timeout:15000});
    expect(r.status,r.stderr).toBe(code);
  }
  worker("crash",73);
  const {tasks,checkpoints}=setup(dir);
  const [task]=await tasks.list(1);
  const id=task!.taskId;
  expect(task!.status).toBe("running");
  expect(checkpoints.load(id)?.cities.map(c=>c.city)).toEqual(["苏州"]);
  appendFileSync(join(dir,"tasks",id+".events.jsonl"),'{"task_id":');
  worker("resume",0);
  worker("resume",0);
  const final=await setup(dir).tasks.snapshot(id);
  expect(final?.status).toBe("completed");
  expect(final?.usage).toEqual({inputTokens:58,outputTokens:11});
  expect(final?.activities.some(a=>a.tool==="checkpoint_resume")).toBe(true);
  expect(readFileSync(join(dir,"calls.txt"),"utf8").trim().split("\n")).toEqual(["苏州","无锡","plan:苏州公园,无锡公园:9946"]);
  expect(checkpoints.load(id)).toBeUndefined();
},50000);

it.each(["expired","limit","budget","corrupt","different","missing"])("拒绝异常恢复 %s",async(kind)=>{
  const {dir,tasks,checkpoints,useCase,run}=setup();
  const state=initialState("test",request);
  if(kind==="expired") state.created-=86400001;
  if(kind==="limit") state.resumes=2;
  if(kind==="budget") state.usage.inputTokens=10000;
  if(kind==="different") state.identity="other";
  await tasks.create("test",request);
  if(kind!=="missing") checkpoints.save("test",state);
  if(kind==="corrupt") writeFileSync(join(dir,"checkpoints",readdirSync(join(dir,"checkpoints"))[0]!),"bad");
  await useCase.resumeOnStartup();
  expect(run).not.toHaveBeenCalled();
  expect((await tasks.get("test"))?.status).toBe("failed");
});

it("规划已返回但终态未写时直接复验，不再调用模型",async()=>{
  const {tasks,useCase,checkpoints,run}=setup();
  const state=initialState("test",request);
  state.result={plan};
  await tasks.create("test",request);
  checkpoints.save("test",state);
  await useCase.resumeOnStartup();
  expect(run).not.toHaveBeenCalled();
  expect((await tasks.get("test"))?.status).toBe("completed");
});

it("优雅退出保留检查点，用户取消则不再恢复",async()=>{
  for(const shutdown of [true,false]){
    const {dir,deps}=setup();
    let started!:()=>void;
    const ready=new Promise<void>(resolve=>started=resolve);
    const service=new PlanTripUseCase({...deps,agent:{async dispose(){},async run(opts){
      started();
      return new Promise<never>((_,reject)=>opts.signal!.addEventListener("abort",()=>reject(opts.signal!.reason)));
    }}});
    const {taskId}=await service.submit(request);
    await ready;
    if(shutdown) service.pauseForShutdown();
    else service.cancel(taskId);
    await new Promise(resolve=>setImmediate(resolve));
    const next=setup(dir);
    await next.useCase.resumeOnStartup();
    expect(next.run).toHaveBeenCalledTimes(shutdown?1:0);
    expect((await next.tasks.get(taskId))?.status).toBe(shutdown?"completed":"cancelled");
  }
});

it("Fastify 监听成功后自动恢复，复验已保存的结果且不请求外部服务",async()=>{
  const {dir,tasks,checkpoints}=setup();
  const state=initialState("boot",request);
  state.result={plan};
  checkpoints.save("boot",state);
  await tasks.create("boot",request);
  const result=spawnSync(process.execPath,["--import","tsx",fileURLToPath(new URL("./checkpoint-worker.ts",import.meta.url)),dir,"boot"],
    {encoding:"utf8",windowsHide:true,timeout:20000});
  expect(result.status,result.stderr).toBe(0);
  expect((await setup(dir).tasks.get("boot"))?.status).toBe("completed");
  expect(checkpoints.load("boot")).toBeUndefined();
},25000);
