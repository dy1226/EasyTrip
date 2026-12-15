import type { Clock, Logger, MemoryItem, MemoryStore } from "../ports/index.ts";
import type { AppConfig } from "../config/index.ts";

/**
 * 记忆管理：权重衰减（惰性遗忘）、同文本合并、TOP-K 召回、Prompt 组装。
 * 业务逻辑与存储实现分离（MemoryStore 端口），可跑在 SQLite 或内存上。
 */

const DAY_MS = 86_400_000;

export class InMemoryStore implements MemoryStore {
  private storage = new Map<string, Map<string, MemoryItem>>();

  async init(): Promise<void> {}
  async save(userId: string, item: MemoryItem): Promise<void> {
    if (!this.storage.has(userId)) this.storage.set(userId, new Map());
    this.storage.get(userId)!.set(item.memoryId, item);
  }
  async listAll(userId: string): Promise<MemoryItem[]> {
    return [...(this.storage.get(userId)?.values() ?? [])].map((item) => ({ ...item }));
  }
  async saveMany(userId: string, items: MemoryItem[]): Promise<void> {
    for (const item of items) await this.save(userId, item);
  }
  async delete(userId: string, memoryId: string): Promise<boolean> {
    return this.storage.get(userId)?.delete(memoryId) ?? false;
  }
  async clear(userId: string): Promise<void> {
    this.storage.get(userId)?.clear();
  }
}

export class MemoryManager {
  constructor(
    private readonly store: MemoryStore,
    private readonly config: AppConfig,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  private get opts() {
    return this.config.memory;
  }

  /** 衰减 + 过滤；返回存活条目与被淘汰 id。 */
  private decay(items: MemoryItem[]): { valid: MemoryItem[]; removed: string[] } {
    const now = this.clock.now();
    const valid: MemoryItem[] = [];
    const removed: string[] = [];
    for (const item of items) {
      const days = (now - item.lastAccessTime) / DAY_MS;
      item.weight *= this.opts.decayFactor ** days;
      item.lastAccessTime = now;
      if (item.weight >= this.opts.threshold) valid.push(item);
      else removed.push(item.memoryId);
    }
    return { valid, removed };
  }

  async recall(userId: string): Promise<MemoryItem[]> {
    const all = await this.store.listAll(userId);
    const { valid, removed } = this.decay(all);
    for (const id of removed) {
      await this.store.delete(userId, id);
      this.logger.info(`[memory:forget] user=${userId.slice(0, 8)} id=${id}`);
    }
    // 衰减后的权重必须写回，否则重启后衰减白做（SQLite 实现每次返回新对象）。
    if (valid.length > 0) {
      if (this.store.saveMany) await this.store.saveMany(userId, valid);
      else for (const item of valid) await this.store.save(userId, item);
    }
    return valid.sort((a, b) => b.weight - a.weight).slice(0, this.opts.maxRecall);
  }

  async add(userId: string, content: string, source: string, initWeight: number): Promise<void> {
    if (initWeight < this.opts.minInitWeight) return;
    const all = await this.store.listAll(userId);
    const existing = all.find((item) => item.content.trim() === content.trim());
    if (existing) {
      existing.weight = Math.min(10, existing.weight + initWeight * 0.4);
      existing.lastAccessTime = this.clock.now();
      await this.store.save(userId, existing);
      this.logger.info(`[memory:merge] user=${userId.slice(0, 8)} w=${existing.weight.toFixed(2)}`);
      return;
    }
    const now = this.clock.now();
    await this.store.save(userId, {
      memoryId: crypto.randomUUID(),
      content,
      source,
      weight: initWeight,
      createTime: now,
      lastAccessTime: now,
    });
  }

  /** 组装注入规划 Prompt 的偏好文本。 */
  async buildPromptSnippet(userId: string): Promise<string> {
    if (!this.opts.enabled || !userId) return "";
    const memories = await this.recall(userId);
    if (memories.length === 0) return "";
    const lines = memories.map((item) => `- ${item.content.slice(0, this.opts.maxSingleContent).trim()}`);
    return `【用户历史旅行偏好】\n${lines.join("\n")}`;
  }

  async list(userId: string): Promise<MemoryItem[]> {
    return this.recall(userId);
  }

  async delete(userId: string, memoryId: string): Promise<boolean> {
    return this.store.delete(userId, memoryId);
  }

  async clear(userId: string): Promise<void> {
    await this.store.clear(userId);
  }
}
