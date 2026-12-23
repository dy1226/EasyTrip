/**
 * 基于 node:sqlite（Node 22 内置）的持久化存储。
 *
 *  - MemoryStore：用户偏好记忆（替代旧版可选 aiosqlite 的 SqliteMemoryStore）；
 *  - CacheStore：POI/天气等外部结果缓存（旧版没有，重复请求会打满配额）。
 *
 * 选择内置 sqlite 而不是 better-sqlite3：后者需要本地编译（C++ 工具链），
 * 在 Windows/Docker 里都是部署负担。
 */

import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import type {
  CacheStore,
  ChatMessageRecord,
  ConversationRecord,
  ConversationStore,
  MemoryItem,
  MemoryStore,
} from "../../ports/index.ts";
import type { AppConfig } from "../../config/index.ts";

export class SqliteMemoryStore implements MemoryStore {
  private readonly db: DatabaseSync;

  constructor(config: AppConfig) {
    this.db = new DatabaseSync(resolve(config.dataDir, "memory.db"));
  }

  async init(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS user_memory (
        user_id TEXT NOT NULL,
        memory_id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        source TEXT NOT NULL,
        weight REAL NOT NULL,
        create_time REAL NOT NULL,
        last_access_time REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_user_memory_user ON user_memory(user_id);
    `);
  }

  async save(userId: string, item: MemoryItem): Promise<void> {
    await this.init();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO user_memory
         (user_id, memory_id, content, source, weight, create_time, last_access_time)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(userId, item.memoryId, item.content, item.source, item.weight, item.createTime, item.lastAccessTime);
  }

  async saveMany(userId: string, items: MemoryItem[]): Promise<void> {
    if (items.length === 0) return;
    await this.init();
    const statement = this.db.prepare(
      `INSERT OR REPLACE INTO user_memory
       (user_id, memory_id, content, source, weight, create_time, last_access_time)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.db.exec("BEGIN");
    try {
      for (const item of items) {
        statement.run(userId, item.memoryId, item.content, item.source, item.weight, item.createTime, item.lastAccessTime);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async listAll(userId: string): Promise<MemoryItem[]> {
    await this.init();
    const rows = this.db.prepare(`SELECT * FROM user_memory WHERE user_id = ?`).all(userId) as Array<
      Record<string, string | number>
    >;
    return rows.map((row) => ({
      memoryId: String(row.memory_id),
      content: String(row.content),
      source: String(row.source),
      weight: Number(row.weight),
      createTime: Number(row.create_time),
      lastAccessTime: Number(row.last_access_time),
    }));
  }

  async delete(userId: string, memoryId: string): Promise<boolean> {
    await this.init();
    const result = this.db
      .prepare(`DELETE FROM user_memory WHERE user_id = ? AND memory_id = ?`)
      .run(userId, memoryId);
    return Number(result.changes) > 0;
  }

  async clear(userId: string): Promise<void> {
    await this.init();
    this.db.prepare(`DELETE FROM user_memory WHERE user_id = ?`).run(userId);
  }
}

export class SqliteCacheStore implements CacheStore {
  private readonly db: DatabaseSync;

  constructor(config: AppConfig) {
    this.db = new DatabaseSync(resolve(config.dataDir, "cache.db"));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv_cache (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        expires_at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS kv_expiry ON kv_cache(expires_at);
      DELETE FROM kv_cache WHERE expires_at <= unixepoch() * 1000;
    `);
  }

  async get<T>(key: string): Promise<T | null> {
    const row = this.db.prepare(`SELECT value, expires_at FROM kv_cache WHERE key = ?`).get(key) as
      | { value: string; expires_at: number }
      | undefined;
    if (!row) return null;
    if (Date.now() >= Number(row.expires_at)) {
      this.db.prepare(`DELETE FROM kv_cache WHERE key = ?`).run(key);
      return null;
    }
    return JSON.parse(row.value) as T;
  }

  private writes = 0;

  async set<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
    if (++this.writes % 128 === 0) {
      this.db.prepare("DELETE FROM kv_cache WHERE expires_at <= ?").run(Date.now());
    }
    this.db
      .prepare(`INSERT OR REPLACE INTO kv_cache (key, value, expires_at) VALUES (?, ?, ?)`)
      .run(key, JSON.stringify(value), Date.now() + ttlSeconds * 1000);
  }
}

/**
 * 对话持久化：会话与消息两张表，全部按 user_id 隔离。
 * 每个查询都带 user_id 条件，避免仅凭 conversation_id 越权读写他人对话。
 */
export class SqliteConversationStore implements ConversationStore {
  private readonly db: DatabaseSync;

  constructor(config: AppConfig) {
    this.db = new DatabaseSync(resolve(config.dataDir, "chat.db"));
  }

  async init(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        plan_id TEXT,
        title TEXT NOT NULL,
        updated_at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id, updated_at);
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(user_id, conversation_id, id);
    `);
  }

  async createConversation(userId: string, planId?: string, title = "新对话"): Promise<ConversationRecord> {
    await this.init();
    const record: ConversationRecord = {
      id: crypto.randomUUID(),
      userId,
      planId,
      title,
      updatedAt: Date.now(),
    };
    this.db
      .prepare(`INSERT INTO conversations (id, user_id, plan_id, title, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run(record.id, record.userId, record.planId ?? null, record.title, record.updatedAt);
    return record;
  }

  async getConversation(userId: string, conversationId: string): Promise<ConversationRecord | null> {
    await this.init();
    const row = this.db
      .prepare(`SELECT * FROM conversations WHERE id = ? AND user_id = ?`)
      .get(conversationId, userId) as Record<string, string | number> | undefined;
    return row ? toConversation(row) : null;
  }

  async listConversations(userId: string): Promise<ConversationRecord[]> {
    await this.init();
    const rows = this.db
      .prepare(`SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC`)
      .all(userId) as Array<Record<string, string | number>>;
    return rows.map(toConversation);
  }

  async appendMessage(userId: string, conversationId: string, message: ChatMessageRecord): Promise<void> {
    await this.init();
    // 先确认会话属于该用户，再写入。
    const owns = await this.getConversation(userId, conversationId);
    if (!owns) throw new Error("对话不存在或无权访问");
    this.db
      .prepare(`INSERT INTO messages (conversation_id, user_id, role, content, at) VALUES (?, ?, ?, ?, ?)`)
      .run(conversationId, userId, message.role, message.content, message.at);
    const title = message.role === "user" && owns.title === "新对话" ? message.content.slice(0, 30) : owns.title;
    this.db
      .prepare(`UPDATE conversations SET updated_at = ?, title = ? WHERE id = ? AND user_id = ?`)
      .run(message.at, title, conversationId, userId);
  }

  async listMessages(userId: string, conversationId: string, limit = 50): Promise<ChatMessageRecord[]> {
    await this.init();
    const rows = this.db
      .prepare(
        `SELECT role, content, at FROM messages
         WHERE user_id = ? AND conversation_id = ?
         ORDER BY id DESC LIMIT ?`,
      )
      .all(userId, conversationId, limit) as Array<Record<string, string | number>>;
    return rows
      .map((row) => ({ role: String(row.role) as ChatMessageRecord["role"], content: String(row.content), at: Number(row.at) }))
      .reverse();
  }

  async deleteConversation(userId: string, conversationId: string): Promise<boolean> {
    await this.init();
    const result = this.db
      .prepare(`DELETE FROM conversations WHERE id = ? AND user_id = ?`)
      .run(conversationId, userId);
    this.db.prepare(`DELETE FROM messages WHERE conversation_id = ? AND user_id = ?`).run(conversationId, userId);
    return Number(result.changes) > 0;
  }
}

function toConversation(row: Record<string, string | number>): ConversationRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    planId: row.plan_id === null ? undefined : String(row.plan_id),
    title: String(row.title),
    updatedAt: Number(row.updated_at),
  };
}
