/**
 * 对话存储的内存实现：语义与 SqliteConversationStore 保持一致，
 * 供单元测试与 NODE_ENV=test 使用（不需要真实数据库文件）。
 */

import type {
  ChatMessageRecord,
  ConversationRecord,
  ConversationStore,
} from "../../ports/index.ts";

export class InMemoryConversationStore implements ConversationStore {
  private readonly conversations = new Map<string, ConversationRecord>();
  private readonly messages = new Map<string, ChatMessageRecord[]>();

  async init(): Promise<void> {}

  async createConversation(userId: string, planId?: string, title = "新对话"): Promise<ConversationRecord> {
    const record: ConversationRecord = { id: crypto.randomUUID(), userId, planId, title, updatedAt: Date.now() };
    this.conversations.set(record.id, record);
    return record;
  }

  async getConversation(userId: string, conversationId: string): Promise<ConversationRecord | null> {
    const record = this.conversations.get(conversationId);
    return record && record.userId === userId ? { ...record } : null;
  }

  async listConversations(userId: string): Promise<ConversationRecord[]> {
    return [...this.conversations.values()]
      .filter((record) => record.userId === userId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((record) => ({ ...record }));
  }

  async appendMessage(userId: string, conversationId: string, message: ChatMessageRecord): Promise<void> {
    const record = await this.getConversation(userId, conversationId);
    if (!record) throw new Error("对话不存在或无权访问");
    const list = this.messages.get(conversationId) ?? [];
    list.push(message);
    this.messages.set(conversationId, list);
    record.updatedAt = message.at;
    if (message.role === "user" && record.title === "新对话") record.title = message.content.slice(0, 30);
    this.conversations.set(conversationId, record);
  }

  async listMessages(userId: string, conversationId: string, limit = 50): Promise<ChatMessageRecord[]> {
    if (!(await this.getConversation(userId, conversationId))) return [];
    return (this.messages.get(conversationId) ?? []).slice(-limit);
  }

  async deleteConversation(userId: string, conversationId: string): Promise<boolean> {
    if (!(await this.getConversation(userId, conversationId))) return false;
    this.messages.delete(conversationId);
    return this.conversations.delete(conversationId);
  }
}
