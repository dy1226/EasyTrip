import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import websocket from "@fastify/websocket";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerRoutes } from "../../src/adapters/web/routes.ts";
import { WsHub } from "../../src/adapters/web/ws-hub.ts";
import { JsonlTaskRepository } from "../../src/adapters/persistence/task-repository.ts";
import { InMemoryConversationStore } from "../../src/adapters/persistence/in-memory-conversation-store.ts";
import { InMemoryStore, MemoryManager } from "../../src/application/memory-manager.ts";
import { PlanTripUseCase } from "../../src/application/plan-trip.ts";
import { loadConfig } from "../../src/config/index.ts";
import type { ChatPayload } from "../../src/application/chat.ts";
import type { AgentRunner, Clock, Logger } from "../../src/ports/index.ts";

/**
 * 路由层集成测试：真实监听端口并发送 HTTP 请求，
 * 覆盖对话持久化与 user_id 隔离。
 *
 * 注：不用 app.inject()，因为 light-my-request 与 ESM 的 cookie 包在 Node 20 下不兼容。
 */

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const clock: Clock = { now: () => Date.now(), sleep: async () => {} };
const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "easytrip-routes-")), ENABLE_USER_MEMORY: "true" });

const agent: AgentRunner = {
  async run() {
    return { plan: null, text: "" };
  },
  async dispose() {},
};

async function buildApp() {
  const app = Fastify();
  await app.register(websocket);
  const tasks = new JsonlTaskRepository(config);
  const conversations = new InMemoryConversationStore();
  const memory = new MemoryManager(new InMemoryStore(), config, clock, logger);
  const chats: ChatPayload[] = [];
  await registerRoutes(app, {
    config,
    tasks,
    planTrip: new PlanTripUseCase({ tasks, agent, memory, publish: () => {} }),
    memory,
    hub: new WsHub(),
    logger,
    chat: async (payload) => {
      chats.push(payload);
      return { success: true, response: `echo: ${payload.message}`, conversation_id: "c-1" };
    },
    conversations,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  const base = typeof address === "object" && address ? `http://127.0.0.1:${address.port}` : "";
  return { app, base, chats, conversations, tasks };
}

describe("routes: /api/chat", () => {
  it("Patch 通过行程编号取回原请求，忽略客户端传入的约束", async () => {
    const { app, tasks, chats } = await buildApp();
    try {
      const id = crypto.randomUUID();
      await tasks.create(id, {
        user_id: "u1", cities: [{ city: "杭州", days: 1 }], city: "杭州",
        travel_days: 1, start_date: "2026-01-01", end_date: "2026-01-01",
        transportation: "公交", accommodation: "民宿",
      });
      const payload = { plan_id: id, mode: "patch", user_id: "u1", message: "换景点", request: { city: "上海" } };
      const res = await app.inject({ method: "POST", url: "/api/chat", payload });
      expect(res.statusCode).toBe(200);
      expect(chats[0]?.request?.city).toBe("杭州");
      const denied = await app.inject({ method: "POST", url: "/api/chat", payload: { ...payload, user_id: "u2" } });
      expect(denied.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
  /** fetch 的 json() 返回 unknown，这里统一断言成约定的响应形状。 */
  const readJson = async <T>(response: Response): Promise<T> => (await response.json()) as T;
  type ListResponse = { data: { id: string }[] };
  type ResultResponse = { success: boolean };

  it("把 message / conversation_id / mode 透传给用例", async () => {
    const { app, base, chats } = await buildApp();
    const response = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "第三天有夜宵吗", conversation_id: "c-1", mode: "patch", user_id: "u1" }),
    });
    expect(response.status).toBe(200);
    expect(await readJson<{ success: boolean; response: string }>(response)).toMatchObject({
      success: true,
      response: "echo: 第三天有夜宵吗",
    });
    expect(chats[0]).toMatchObject({ conversation_id: "c-1", mode: "patch", user_id: "u1" });
    await app.close();
  });

  it("空消息返回 400", async () => {
    const { app, base } = await buildApp();
    const response = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "  " }),
    });
    expect(response.status).toBe(400);
    await app.close();
  });

  it("会话列表与消息接口按 user_id 隔离", async () => {
    const { app, base, conversations } = await buildApp();
    const created = await conversations.createConversation("u1", "plan-1");
    await conversations.appendMessage("u1", created.id, { role: "user", content: "hi", at: 1 });

    const own = await readJson<ListResponse>(await fetch(`${base}/api/chat/conversations?user_id=u1`));
    expect(own.data).toHaveLength(1);

    const other = await readJson<ListResponse>(await fetch(`${base}/api/chat/conversations?user_id=u2`));
    expect(other.data).toHaveLength(0);

    const messages = await fetch(`${base}/api/chat/conversations/${created.id}/messages?user_id=u1`);
    expect((await readJson<ListResponse>(messages)).data).toHaveLength(1);

    // 其他用户读取同一会话：404。
    const denied = await fetch(`${base}/api/chat/conversations/${created.id}/messages?user_id=u2`);
    expect(denied.status).toBe(404);

    // 其他用户删除：失败，会话仍在。
    const removeOther = await readJson<ResultResponse>(
      await fetch(`${base}/api/chat/conversations/${created.id}?user_id=u2`, { method: "DELETE" }),
    );
    expect(removeOther.success).toBe(false);

    const removeOwn = await readJson<ResultResponse>(
      await fetch(`${base}/api/chat/conversations/${created.id}?user_id=u1`, { method: "DELETE" }),
    );
    expect(removeOwn.success).toBe(true);
    await app.close();
  });
});
