import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { score, type Turn } from "../../eval/score.ts";
import { normalizeTripRequest } from "../../src/contracts/index.ts";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/config/index.ts";
import type { CacheStore, Clock, Logger, MapProvider, ContentSearchProvider } from "../../src/ports/index.ts";
import type { EasyTripExtension } from "../../src/adapters/pi/extensions/index.ts";

/**
 * agent-runner 装配测试：不连真实模型，只验证
 *  - 内联扩展工厂在 noExtensions: true 下仍然被 pi 加载（这是接线的关键前提）；
 *  - MCP/额外工具缺省时 runner 仍能正常构造。
 *
 * 注意：pi SDK 依赖 node:fs 的 globSync（Node 22+）。本机低于 22 时整体跳过，
 * 因此这里用动态 import，保证模块级不会先崩。
 */

const nodeMajor = Number(process.versions.node.split(".")[0]);
const canLoadSdk = nodeMajor >= 22;

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const clock: Clock = { now: () => Date.now(), sleep: async () => {} };

const map: MapProvider = {
  name: "fake-map",
  async searchPoi() {
    return "POI";
  },
  async getWeather() {
    return "晴";
  },
  async geocode() {
    return { longitude: 120, latitude: 30 };
  },
};

const content: ContentSearchProvider = {
  name: "fake-content",
  async searchAttractions() {
    return "景点";
  },
};

const cache: CacheStore = {
  async get() {
    return null;
  },
  async set() {},
};

const noopExtension: EasyTripExtension = () => {};

const config = () =>
  loadConfig({
    DATA_DIR: mkdtempSync(join(tmpdir(), "easytrip-runner-")),
    LLM_BASE_URL: "http://127.0.0.1:9/v1",
    LLM_API_KEY: "test",
    LLM_MODEL_ID: "test-model",
  });

describe.skipIf(!canLoadSdk)("PiAgentRunner 装配（需要 Node 22+）", () => {
  it.each(["complete", "exhausted", "local", "full"])("本地 SDK 提交修复 %s", async scenario => {
    const exhausted = scenario === "exhausted";
    const local = scenario === "local" || scenario === "full";
    const payloads: string[] = [];
    const { PiAgentRunner } = await import("../../src/adapters/pi/agent-runner.ts");
    const file = (folder: string) => JSON.parse(readFileSync(
      new URL(`../../eval/${folder}/${local ? "multi-city-2d" : "single-city-4d-budget"}.json`, import.meta.url), "utf8",
    ));
    const request = normalizeTripRequest(file("cases").request);
    const { attempts } = file("fixtures");
    if (local) {
      attempts[0].cities = ["苏州","无锡"];
      attempts[0].days[0].description = "原稿第一天详细信息".repeat(100);
      attempts[1].days = [attempts[1].days[1]];
    }
    if (exhausted) attempts.splice(1, 1, attempts[0], attempts[0]);
    let index = 0;
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      payloads.push(Buffer.concat(chunks).toString("utf8"));
      const plan = attempts[index++];
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const delta = plan ? {
        role: "assistant", tool_calls: [{
          index: 0, id: "call_" + index, type: "function",
          function: { name: "submit_trip_plan", arguments: JSON.stringify(plan) },
        }],
      } : { role: "assistant", content: "结束" };
      for (const chunk of [
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: plan ? "tool_calls" : "stop" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
      ]) res.write(`data: ${JSON.stringify({ id: "test", model: "test-model", ...chunk })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("测试端口不可用");
      const cfg = config();
      if (scenario === "full") cfg.contextMode = "full";
      cfg.settings.openai_base_url = `http://127.0.0.1:${address.port}/v1`;
      const runner = new PiAgentRunner({ config: cfg, map, content, cache, clock, logger });
      const turns: Turn[] = [];
      const result = await runner.run({ request, taskId: "eval-sdk", onTurn: t => turns.push(t) });
      if (exhausted) {
        expect(index).toBe(3);
        expect(result.plan).toBeNull();
        expect(result.partial?.recovery.failed.map(f => f.day_index)).toEqual([1, 2, 3]);
        expect(result.partial?.days[0]?.attractions).toHaveLength(1);
        return;
      }
      if (local) {
        expect(result.plan?.days.map(d=>d.city)).toEqual(["苏州","无锡"]);
        expect(result.plan?.days[0]?.description).toBe(attempts[0].days[0].description);
        expect(payloads[1]).toContain("CITY");
        expect(payloads[1]?.includes("原稿第一天详细信息")).toBe(scenario === "full");
        expect(readFileSync(result.sessionFile!, "utf8")).toContain("原稿第一天详细信息");
        return;
      }
      expect(result.plan?.days).toHaveLength(4);
      const c = score("重庆", request, { turns }, "live");
      expect(c.attempts.map(a => a.accepted)).toEqual([false, true]);
      expect(c.attempts[0]?.issues.map(i => i.code)).toContain("DAY_COUNT");
      expect(c.status).toBe("repaired");
      expect(c.tokens).toBe(15 * index);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });

  it("编辑行程先发摘要，按需读取目标日，提交后保留其他日期",async()=>{
    const { PiAgentRunner } = await import("../../src/adapters/pi/agent-runner.ts");
    const { attempts } = JSON.parse(readFileSync(new URL("../../eval/fixtures/multi-city-2d.json",import.meta.url),"utf8"));
    const plan=attempts[1];
    plan.days[0].description="无需读取的第一天";
    plan.days[1].description="要修改的第二天";
    const payloads:string[]=[];
    const server=createServer(async(req,res)=>{
      const chunks=[];
      for await(const chunk of req) chunks.push(chunk);
      payloads.push(Buffer.concat(chunks).toString("utf8"));
      const read=payloads.length===1;
      const delta={role:"assistant",tool_calls:[{index:0,id:"step_"+payloads.length,type:"function",
        function:{name:read?"read_trip_day":"patch_trip_plan",arguments:JSON.stringify(read?{day_index:1}:
          {op:"update_day_meta",day_index:1,description:"无锡慢游"})}}]};
      res.writeHead(200,{"Content-Type":"text/event-stream"});
      for (const chunk of [{delta,finish_reason:null},{delta:{},finish_reason:"tool_calls"}])
        res.write("data: "+JSON.stringify({id:"mock",model:"test-model",choices:[{index:0,...chunk}]})+"\n\n");
      res.end("data: [DONE]\n\n");
    });
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    try {
      const address=server.address();
      if(!address || typeof address==="string") throw Error("测试端口不可用");
      const cfg=config();
      cfg.settings.openai_base_url=`http://127.0.0.1:${address.port}/v1`;
      const runner=new PiAgentRunner({config:cfg,map,content,cache,clock,logger});
      const result=await runner.runChatPatch({plan,message:"改第二天的描述",history:[],signal:AbortSignal.timeout(8000)});
      expect(payloads).toHaveLength(2);
      expect(payloads[0]).not.toContain("要修改的第二天");
      expect(payloads[1]).toContain("要修改的第二天");
      expect(payloads[1]).not.toContain("无需读取的第一天");
      expect(result.plan?.days.map(d=>d.description)).toEqual(["无需读取的第一天","无锡慢游"]);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });

  it("没有额外工具时也能构造（MCP 不可用不阻塞）", async () => {
    const { PiAgentRunner } = await import("../../src/adapters/pi/agent-runner.ts");
    const runner = new PiAgentRunner({ config: config(), map, content, cache, clock, logger });
    expect(runner).toBeInstanceOf(PiAgentRunner);
  });

  it("内联扩展在 noExtensions:true 下仍被 ResourceLoader 加载", async () => {
    const { DefaultResourceLoader } = await import("@earendil-works/pi-coding-agent");
    const loader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: mkdtempSync(join(tmpdir(), "easytrip-agent-")),
      noExtensions: true,
      extensionFactories: [noopExtension],
    });
    await loader.reload();
    expect(loader.getExtensions().extensions).toHaveLength(1);
  });

  it("deps 里保存了扩展与额外工具", async () => {
    const { PiAgentRunner } = await import("../../src/adapters/pi/agent-runner.ts");
    const runner = new PiAgentRunner({ config: config(), map, content, cache, clock, logger, extensions: [noopExtension] });
    const deps = (runner as unknown as { deps: { extensions?: EasyTripExtension[]; extraTools?: unknown[] } }).deps;
    expect(deps.extensions).toHaveLength(1);
    expect(deps.extraTools ?? []).toHaveLength(0);
  });
});
