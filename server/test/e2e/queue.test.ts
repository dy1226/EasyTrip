import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { Telemetry } from "../../src/adapters/observability/telemetry.ts";
import { createTracer } from "../../src/adapters/observability/tracer.ts";
import type { Checkpoint } from "../../src/application/checkpoint.ts";
import { Accounts } from "../../src/adapters/persistence/accounts.ts";
import { PgTasks } from "../../src/adapters/persistence/pg-tasks.ts";
import { Pool } from "pg";
import { Queue } from "bullmq";
import { promisify } from "node:util";
import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeTripRequest } from "../../src/contracts/index.ts";
import { MemoryManager, InMemoryStore } from "../../src/application/memory-manager.ts";
import { SystemClock, createLogger } from "../../src/adapters/system.ts";
import { loadConfig } from "../../src/config/index.ts";
import { TaskRuntime } from "../../src/adapters/queue/task-runtime.ts";
import type { AgentRunnerOptions } from "../../src/ports/index.ts";

const pg = process.env.TEST_DATABASE_URL,
  redis = process.env.TEST_REDIS_URL;
const fixture = (folder: string) =>
  JSON.parse(readFileSync(new URL("../../eval/" + folder + "/multi-city-2d.json", import.meta.url), "utf8"));
const request = normalizeTripRequest(fixture("cases").request);
const plan = fixture("fixtures").attempts[1];

describe.skipIf(!pg || !redis)("PostgreSQL + Redis 队列集成", () => {
  const name = "trip_" + crypto.randomUUID().replaceAll("-", "");
  let telemetry: Telemetry | undefined;
  let started = false;
  let admin: Pool, api: TaskRuntime, worker: TaskRuntime, dbUrl: string;
  const dir = mkdtempSync(join(tmpdir(), "trip-test-"));
  const run = vi.fn(async (options: AgentRunnerOptions) => {
    options.onUsage?.({ inputTokens: 5, outputTokens: 2 });
    return { plan, text: "ok" };
  });
  beforeAll(async () => {
    admin = new Pool({ connectionString: pg });
    await admin.query("CREATE SCHEMA " + name);
    const url = new URL(pg!);
    url.searchParams.set("options", "-c search_path=" + name);
    dbUrl = url.href;
    const config = loadConfig({ DATA_DIR: dir });
    const deps = {
      tracerFactory: (id: string, state?: Checkpoint) =>
        createTracer({ clock: new SystemClock(), observer: telemetry?.observer(id, state) }),
      agent: { run, async dispose() {} },
      memory: new MemoryManager(new InMemoryStore(), config, new SystemClock(), createLogger("error")),
    };
    api = new TaskRuntime(url.href, redis!, deps, name);
    worker = new TaskRuntime(url.href, redis!, deps, name);
    await api.tasks.init();
    await worker.tasks.init();
  });
  afterAll(async () => {
    await worker?.close();
    await api?.close();
    await admin.query("DROP SCHEMA IF EXISTS " + name + " CASCADE");
    await admin.end();
  });
  it("跨连接并发预留、幂等建单和取消在同一事务内完成",async()=>{
    const ledger=new Accounts(dir,400000,api.tasks.db);
    await ledger.init();
    const user=(await ledger.register("quota","test-password"))!;
    const repo=new PgTasks(api.tasks.db,undefined,ledger);
    const input={...request,user_id:user.id};
    const ids=await Promise.all(Array.from({length:8},()=>repo.enqueue(crypto.randomUUID(),input,"single")));
    expect(new Set(ids).size).toBe(1);
    expect((await ledger.summary(user.id)).held).toBe(400000);
    await Promise.allSettled(Array.from({length:8},()=>repo.enqueue(crypto.randomUUID(),input)));
    const records=await repo.list(10,user.id);
    expect(records).toHaveLength(3);
    expect((await ledger.summary(user.id)).held).toBe(1200000);
    const claim=await repo.claim(ids[0]!);
    await claim!.tasks.append(ids[0]!,{status:"failed",stage:"failed",message:"test",progress:100,usage:{inputTokens:7,outputTokens:1}});
    for(const record of records)await repo.cancel(record.taskId);
    expect(await ledger.summary(user.id)).toMatchObject({held:0,used:8});
  });
  it("并发重复提交只创建一个任务，内容冲突返回409，取消后不再投递", async () => {
    const tasks = api.tasks;
    const ids = await Promise.all(
      Array.from({ length: 20 }, () => tasks.enqueue(crypto.randomUUID(), request, "same")),
    );
    expect(new Set(ids).size).toBe(1);
    expect(await tasks.due()).toEqual([ids[0]]);
    await expect(tasks.enqueue(crypto.randomUUID(), { ...request, travel_days: 7 }, "same")).rejects.toMatchObject(
      { status: 409 },
    );
    expect(await tasks.cancel(ids[0]!)).toBe(true);
    expect(await tasks.claim(ids[0]!)).toBeNull();
    expect(await tasks.cancel(ids[0]!)).toBe(false);
  });
  it("租约过期后由新执行者接管，旧执行者不能覆盖状态或检查点", async () => {
    const id = await api.tasks.enqueue(crypto.randomUUID(), request);
    const a = (await api.tasks.claim(id))!;
    expect(await worker.tasks.claim(id)).toBeNull();
    await a.tasks.append(id, { status: "running", stage: "collecting", progress: 20, message: "苏州完成" });
    const saved = a.state!;
    saved.cities = [{ city: "苏州", days: 1, status: "ready", candidates: [] }];
    saved.usage.inputTokens = 120;
    await a.tasks.persist(id, saved);
    await api.tasks.db.query("UPDATE trip_tasks SET expires=now() WHERE id=$1", [id]);
    await worker.run(id);
    expect(run.mock.calls.at(-1)?.[0].completedCities).toEqual(saved.cities);
    expect((await api.tasks.snapshot(id))?.usage?.inputTokens).toBe(125);
    await expect(a.tasks.persist(id, saved)).rejects.toThrow("租约失效");
    await expect(
      a.tasks.append(id, { status: "running", stage: "collecting", progress: 5, message: "旧任务" }),
    ).rejects.toThrow();
    expect((await api.tasks.get(id))?.status).toBe("completed");
  });
  it("模型已返回时只复验结果，过期检查点直接终止", async () => {
    run.mockClear();
    for (const expired of [false, true]) {
      const id = await api.tasks.enqueue(crypto.randomUUID(), request);
      const a = (await api.tasks.claim(id))!;
      const saved = a.state!;
      if (expired) saved.created -= 86400001;
      else saved.result = { plan };
      await a.tasks.persist(id, saved);
      await a.tasks.release(id);
      await worker.run(id);
      expect((await api.tasks.get(id))?.status).toBe(expired ? "failed" : "completed");
    }
    expect(run).not.toHaveBeenCalled();
  });
  it("子进程写完苏州后崩溃，接管者读取已提交的城市和用量", async () => {
    run.mockClear();
    const id = await api.tasks.enqueue(crypto.randomUUID(), request);
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", fileURLToPath(new URL("./queue-crash.ts", import.meta.url)), id, dir],
      {
        windowsHide: true,
        timeout: 12000,
        encoding: "utf8",
        env: { ...process.env, TEST_DATABASE_URL: dbUrl },
      },
    );
    expect(child.status, child.stderr).toBe(73);
    expect(await worker.tasks.claim(id)).toBeNull();
    await api.tasks.db.query("UPDATE trip_tasks SET expires=now() WHERE id=$1", [id]);
    await worker.run(id);
    expect(run.mock.calls[0]?.[0].completedCities?.[0]?.city).toBe("苏州");
    expect((await api.tasks.get(id))?.usage).toEqual({ inputTokens: 30, outputTokens: 3 });
  });
  it("运行中取消立即封锁旧执行者，单日修复同一时刻仅一个实例可持有租约", async () => {
    const id = await api.tasks.enqueue(crypto.randomUUID(), request);
    const a = (await worker.tasks.claim(id))!;
    await a.tasks.append(id, { status: "running", stage: "collecting", progress: 20, message: "研究中" });
    await api.tasks.cancel(id);
    expect(await a.tasks.renew(id)).toBe(false);
    await expect(a.tasks.persist(id, a.state!)).rejects.toThrow();
    const second = await api.tasks.enqueue(crypto.randomUUID(), request);
    const b = (await worker.tasks.claim(second))!;
    await b.tasks.append(second, { status: "running", stage: "planning", progress: 50, message: "规划中" });
    await b.tasks.append(second, { status: "partial", stage: "partial", progress: 100, message: "等待修复" });
    const leases = await Promise.all([worker.tasks.claim(second, true), api.tasks.claim(second, true)]);
    expect(leases.filter(Boolean)).toHaveLength(1);
    await leases.find(Boolean)!.tasks.release(second);
  });
  it("已落库的积压任务经 BullMQ 独立消费，按序追赶事件，终态清理", async () => {
    run.mockClear();
    const id = await api.tasks.enqueue(crypto.randomUUID(), request);
    const initial = await api.tasks.readSnapshot(id);
    expect(initial?.snapshot.status).toBe("queued");
    await api.start("api");
    const queue = new Queue(name, { connection: { url: redis! } });
    try {
      // Simulate losing an acknowledged Redis entry before any worker starts.
      await vi.waitFor(async () => expect(await queue.getJob(id)).toBeDefined(), { timeout: 4000 });
      await (await queue.getJob(id))!.remove();
      await api.tasks.db.query("UPDATE trip_outbox SET due=now() WHERE task_id=$1", [id]);
      await api.dispatch();
      await vi.waitFor(async () => expect(await queue.getJob(id)).toBeDefined(), { timeout: 4000 });
    } finally {
      await queue.close();
    }
    await worker.start("worker", 1);
    started = true;
    await vi.waitFor(async () => expect((await api.tasks.get(id))?.status).toBe("completed"), { timeout: 10000 });
    await worker.run(id);
    expect(run).toHaveBeenCalledTimes(1);
    const events = await api.tasks.eventsAfter(id, initial!.seq);
    expect(events.at(-1)?.event.status).toBe("completed");
    expect(events.map((x) => Number(x.seq))).toEqual(events.map((_, i) => i + 2));
    expect((await api.tasks.db.query("SELECT * FROM trip_outbox")).rowCount).toBe(0);
    expect(
      (await api.tasks.db.query("SELECT checkpoint FROM trip_tasks WHERE id=$1", [id])).rows[0].checkpoint,
    ).toBeNull();
  });

  it("API 幂等重试返回相同任务，WebSocket 收到异进程仓库事件", async () => {
    worker.tasks.accounts = new Accounts(dir,400000,worker.tasks.db);
    await worker.tasks.accounts.init();
    if (!started) await worker.start("worker", 1);
    const spans: { traceId: string; name: string; spanId: string; parentSpanId?: string }[] = [];
    const sink = createServer((req, res) => {
      let body = "";
      req.on("data", (buf) => (body += buf));
      req.on("end", () => {
        for (const r of JSON.parse(body).resourceSpans) for (const s of r.scopeSpans) spans.push(...s.spans);
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
    const address = sink.address();
    if (!address || typeof address === "string") throw Error("未启动 OTLP 测试端点");
    const endpoint = "http://127.0.0.1:" + address.port + "/v1/traces";
    telemetry = new Telemetry({ role: "worker", endpoint });
    try {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--import", "tsx", fileURLToPath(new URL("./queue-api.ts", import.meta.url)), name, dir],
        {
          windowsHide: true,
          timeout: 18000,
          env: {
            ...process.env,
            TRIP_ROLE: "api",
            TRIP_AUTH_ENABLED: "true",
            DATABASE_URL: dbUrl,
            REDIS_URL: redis,
            OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint,
          },
        },
      );
      await telemetry.flush();
      const traceId = stdout.match(/trace=([0-9a-f]{32})/)?.[1];
      expect(traceId).toBeTruthy();
      const chain = spans.filter((s) => s.traceId === traceId);
      const get = (name: string) => chain.find((s) => s.name === name)!;
      expect(get("queue.wait").parentSpanId).toBe(get("POST /api/trip/plan").spanId);
      expect(get("task.execute").parentSpanId).toBe(get("queue.wait").spanId);
      expect(get("agent.run").parentSpanId).toBe(get("task.execute").spanId);
    } finally {
      await telemetry.close();
      sink.close();
    }
  });
});
