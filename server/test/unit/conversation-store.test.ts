import { describe, expect, it } from "vitest";
import { InMemoryConversationStore } from "../../src/adapters/persistence/in-memory-conversation-store.ts";

/**
 * 对话持久化：按 user_id 隔离是核心约束，
 * 无论是读写消息还是删除会话，都不能仅凭 conversation_id 越权。
 */

describe("ConversationStore（用户隔离）", () => {
  it("新建会话后可以按 user_id 查询", async () => {
    const store = new InMemoryConversationStore();
    const created = await store.createConversation("u1", "plan-1");
    expect(await store.getConversation("u1", created.id)).not.toBeNull();
    expect(await store.listConversations("u1")).toHaveLength(1);
    expect(await store.listConversations("u2")).toHaveLength(0);
  });

  it("其他用户无法读取同一会话", async () => {
    const store = new InMemoryConversationStore();
    const created = await store.createConversation("u1");
    expect(await store.getConversation("u2", created.id)).toBeNull();
    expect(await store.listMessages("u2", created.id)).toHaveLength(0);
  });

  it("其他用户无法向同一会话写入消息", async () => {
    const store = new InMemoryConversationStore();
    const created = await store.createConversation("u1");
    await expect(
      store.appendMessage("u2", created.id, { role: "user", content: "hi", at: 1 }),
    ).rejects.toThrow(/无权访问/);
  });

  it("其他用户无法删除同一会话", async () => {
    const store = new InMemoryConversationStore();
    const created = await store.createConversation("u1");
    expect(await store.deleteConversation("u2", created.id)).toBe(false);
    expect(await store.getConversation("u1", created.id)).not.toBeNull();
  });

  it("消息按时间顺序返回，首条用户消息成为标题", async () => {
    const store = new InMemoryConversationStore();
    const created = await store.createConversation("u1");
    await store.appendMessage("u1", created.id, { role: "user", content: "帮我调整第二天行程", at: 1 });
    await store.appendMessage("u1", created.id, { role: "assistant", content: "已调整", at: 2 });
    const messages = await store.listMessages("u1", created.id);
    expect(messages.map((m) => m.content)).toEqual(["帮我调整第二天行程", "已调整"]);
    expect((await store.getConversation("u1", created.id))!.title).toBe("帮我调整第二天行程");
  });

  it("limit 只保留最近的消息", async () => {
    const store = new InMemoryConversationStore();
    const created = await store.createConversation("u1");
    for (let i = 0; i < 5; i += 1) {
      await store.appendMessage("u1", created.id, { role: "user", content: `msg-${i}`, at: i });
    }
    const messages = await store.listMessages("u1", created.id, 2);
    expect(messages.map((m) => m.content)).toEqual(["msg-3", "msg-4"]);
  });
});
