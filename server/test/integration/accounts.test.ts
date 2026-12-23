import { afterAll, beforeAll, describe, it, expect, vi } from "vitest";
import Fastify from "fastify";
import websocket from "@fastify/websocket";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { Accounts, QuotaError } from "../../src/adapters/persistence/accounts.ts";
import { JsonlTaskRepository } from "../../src/adapters/persistence/task-repository.ts";
import { registerAuth } from "../../src/adapters/web/auth.ts";
import { registerRoutes } from "../../src/adapters/web/routes.ts";
import { WsHub } from "../../src/adapters/web/ws-hub.ts";
import { InMemoryConversationStore } from "../../src/adapters/persistence/in-memory-conversation-store.ts";
import { MemoryManager, InMemoryStore } from "../../src/application/memory-manager.ts";
import { PlanTripUseCase } from "../../src/application/plan-trip.ts";
import { loadConfig } from "../../src/config/index.ts";
import { SystemClock, createLogger } from "../../src/adapters/system.ts";

describe("账号与费用治理", () => {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "account-test-")) });
  const app = Fastify();
  const tasks = new JsonlTaskRepository(config);
  const conversations = new InMemoryConversationStore();
  const logger = createLogger("error");
  const store = new InMemoryStore();
  const memory = new MemoryManager(store, config, new SystemClock(), logger);
  const password = "example-only-123";
  let accounts: Accounts, alice: string, bob: string, uid: string;
  const call = (url: string, cookie = "", payload?: object, origin?: string) =>
    app.inject({
      url,
      headers: origin ? { cookie, origin } : { cookie },
      method: payload ? "POST" : "GET",
      payload,
    });
  const signup = async (username: string) => {
    const res = await call("/api/auth/register", "", { username, password });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["set-cookie"]).toContain("HttpOnly");
    return String(res.headers["set-cookie"]).split(";")[0]!;
  };
  beforeAll(async () => {
    vi.stubEnv("TRIP_ADMIN_PASSWORD", password);
    vi.stubEnv("TRIP_DAILY_TOKENS", "210");
    vi.stubEnv("TRIP_INPUT_CNY_PER_M", "2");
    vi.stubEnv("TRIP_OUTPUT_CNY_PER_M", "4");
    accounts = new Accounts(config.dataDir, 100);
    await accounts.init();
    await app.register(websocket);
    const watchSession = await registerAuth(app, accounts, tasks, []);
    const agent = {
      run: vi.fn(async (options: import("../../src/ports/index.ts").AgentRunnerOptions) => {
        options.onUsage?.({ inputTokens: 5, outputTokens: 3 });
        throw Error("test");
      }),
      async dispose() {},
    };
    await registerRoutes(app, {
      accounts,
      watchSession,
      config,
      tasks,
      logger,
      conversations,
      memory,
      hub: new WsHub(),
      planTrip: new PlanTripUseCase({ agent, tasks, memory, ledger: accounts, publish() {} }),
      async chat(body) {
        body.onUsage?.({ inputTokens: 1, outputTokens: 2 });
        return { success: true, response: body.user_id! };
      },
    });
    await app.ready();
    alice = await signup("alice");
    bob = await signup("bob");
    uid = (await call("/api/auth/me", alice)).json().user.id;
  });
  afterAll(async () => {
    await app.close();
    accounts.close();
    vi.unstubAllEnvs();
  });
  it("匿名、跨站、普通用户与管理员权限", async () => {
    expect((await call("/api/health")).statusCode).toBe(200);
    expect((await call("/api/trip/history")).statusCode).toBe(401);
    expect((await call("/api/auth/logout", alice, {}, "https://foreign.example")).statusCode).toBe(403);
    expect((await call("/api/settings", bob)).statusCode).toBe(403);
    expect((await call("/api/auth/register", "", { username: "admin", password })).statusCode).toBe(409);
    expect((await call("/api/auth/login", "", { username: "admin", password: password + "x" })).statusCode).toBe(
      401,
    );
    const admin = await call("/api/auth/login", "", { username: "admin", password });
    expect((await call("/api/settings", String(admin.headers["set-cookie"]).split(";")[0])).statusCode).toBe(200);
  });
  it("阻止伪造身份读取任务、订阅、取消、修复、访问对话", async () => {
    const id = crypto.randomUUID();
    await tasks.create(id, { user_id: uid });
    for (const path of ["status", "history", "cancel", "retry-day"]) {
      const res = await call(
        "/api/trip/" + path + "/" + id,
        bob,
        ["status", "history"].includes(path) ? undefined : { user_id: uid },
      );
      expect(res.statusCode).toBe(404);
    }
    await expect(app.injectWS("/api/trip/ws/" + id, { headers: { cookie: bob } })).rejects.toThrow();
    expect((await call("/api/trip/status/" + id, alice)).statusCode).toBe(200);
    const conv = await conversations.createConversation(uid);
    expect((await call("/api/chat/conversations?user_id=" + uid, bob)).json().data).toEqual([]);
    expect((await call("/api/chat/conversations/" + conv.id + "/messages?user_id=" + uid, bob)).statusCode).toBe(
      404,
    );
    expect((await call("/api/chat", bob, { user_id: uid, message: "hi" })).json().response).not.toBe(uid);
    expect((await call("/api/auth/me", bob)).json().usage.used).toBe(3);
    expect(await tasks.list(1, "someone")).toEqual([]);
  });
  it("伪造查询参数不能查看、删除或清空他人的偏好", async () => {
    await store.save(uid, {
      memoryId: "test",
      content: "公园",
      weight: 5,
      source: "test",
      createTime: Date.now(),
      lastAccessTime: Date.now(),
    });
    expect((await call("/api/memory?user_id=" + uid, bob)).json().data).toEqual([]);
    for (const path of ["/api/memory/test", "/api/memory"]) {
      const res = await app.inject({ method: "DELETE", url: path + "?user_id=" + uid, headers: { cookie: bob } });
      expect(res.statusCode).toBe(200);
    }
    expect((await call("/api/memory", alice)).json().data).toHaveLength(1);
  });
  it("服务器覆盖 user_id，规划失败也按实际用量结算", async () => {
    const payload = JSON.parse(
      readFileSync(new URL("../../eval/cases/multi-city-2d.json", import.meta.url), "utf8"),
    ).request;
    const res = await call("/api/trip/plan", alice, { ...payload, user_id: "other" });
    expect(res.statusCode, res.body).toBe(200);
    expect((await tasks.get(res.json().task_id))?.requestPayload).toMatchObject({ user_id: uid });
    await vi.waitFor(async () =>
      expect(await accounts.summary(uid)).toMatchObject({ used: 8, held: 0, estimatedCny: 22 / 1e6 }),
    );
  });
  it("并发竞争不超额，重复结算无效，失败后返还未使用额度", async () => {
    const user = (await accounts.register("quota", password))!;
    const jobs = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => accounts.reserve("a" + i, user.id)),
    );
    expect(jobs.filter((x) => x.status === "fulfilled")).toHaveLength(2);
    await expect(accounts.reserve("blocked", user.id)).rejects.toThrow(QuotaError);
    await accounts.settle("a0", { inputTokens: 2, outputTokens: 1 });
    await accounts.settle("a0");
    await expect(
      accounts.meter(user.id, "retry", async (report) => {
        report({ inputTokens: 3, outputTokens: 1 });
        throw Error("stop");
      }),
    ).rejects.toThrow("stop");
    expect(await accounts.summary(user.id)).toMatchObject({ used: 7, held: 100, remaining: 103 });
    await accounts.reconcile(tasks);
    expect((await accounts.summary(user.id)).held).toBe(0);
  });
  it("站点共享上限跨账号生效，拒绝不消耗请求次数", async () => {
    vi.stubEnv("TRIP_SITE_DAILY_TOKENS", "100");
    vi.stubEnv("TRIP_CALLS_PER_MINUTE", "1");
    const other = new Accounts(mkdtempSync(join(tmpdir(), "site-test-")), 100);
    try {
      await other.init();
      const a = (await other.register("first", password))!,
        b = (await other.register("second", password))!;
      await other.reserve("1", a.id);
      await expect(other.reserve("2", b.id)).rejects.toThrow("全站");
      await other.settle("1");
      await other.reserve("2", b.id);
      await expect(other.reserve("3", b.id)).rejects.toThrow("频繁");
    } finally {
      other.close();
      vi.unstubAllEnvs();
    }
  });
  it("额度不足时 HTTP 返回 429，释放预留后可再次使用", async () => {
    const cookie = await signup("blocked");
    const id = (await call("/api/auth/me", cookie)).json().user.id;
    await accounts.reserve("hold1", id);
    await accounts.reserve("hold2", id);
    expect((await call("/api/chat", cookie, { message: "test" })).statusCode).toBe(429);
    await accounts.settle("hold2");
    expect((await call("/api/chat", cookie, { message: "test" })).statusCode).toBe(200);
    await accounts.settle("hold1");
  });
  it("退出使现有 WebSocket 和旧 Cookie 失效", async () => {
    const token = await signup("socket");
    const id = crypto.randomUUID();
    await tasks.create(id, { user_id: (await call("/api/auth/me", token)).json().user.id });
    const socket = await app.injectWS("/api/trip/ws/" + id, { headers: { cookie: token } });
    const closed = once(socket, "close");
    expect((await call("/api/auth/logout", token, {})).statusCode).toBe(200);
    await closed;
    expect((await call("/api/trip/status/" + id, token)).statusCode).toBe(401);
  });
});
