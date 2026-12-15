import { describe, expect, it } from "vitest";
import { MemoryManager, InMemoryStore } from "../../src/application/memory-manager.ts";
import { loadConfig } from "../../src/config/index.ts";
import type { Clock, Logger } from "../../src/ports/index.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

class FakeClock implements Clock {
  time = 0;
  now(): number {
    return this.time;
  }
  async sleep(): Promise<void> {}
}

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const config = loadConfig({
  DATA_DIR: mkdtempSync(join(tmpdir(), "easytrip-mem-")),
  ENABLE_USER_MEMORY: "true",
  MIN_INIT_WEIGHT: "4",
});

describe("MemoryManager", () => {
  it("低于阈值的候选被忽略", async () => {
    const manager = new MemoryManager(new InMemoryStore(), config, new FakeClock(), logger);
    await manager.add("u1", "偏好：购物", "test", 2);
    expect(await manager.list("u1")).toHaveLength(0);
  });

  it("同文本合并权重", async () => {
    const manager = new MemoryManager(new InMemoryStore(), config, new FakeClock(), logger);
    await manager.add("u1", "偏好：美食", "test", 5);
    await manager.add("u1", "偏好：美食", "test", 5);
    const items = await manager.list("u1");
    expect(items).toHaveLength(1);
    expect(items[0]!.weight).toBeGreaterThan(5);
  });

  it("长时间未访问的记忆衰减后被淘汰", async () => {
    const clock = new FakeClock();
    const manager = new MemoryManager(new InMemoryStore(), config, new FakeClock(), logger);
    await manager.add("u1", "偏好：博物馆", "test", 5);
    // 推进 200 天：0.97^200 ≈ 0.0023，权重远低于阈值 2。
    (manager as unknown as { clock: FakeClock }).clock = clock;
    clock.time += 200 * 86_400_000;
    expect(await manager.list("u1")).toHaveLength(0);
  });

  it("组装偏好片段", async () => {
    const manager = new MemoryManager(new InMemoryStore(), config, new FakeClock(), logger);
    await manager.add("u1", "偏好：自然风光", "test", 6);
    const snippet = await manager.buildPromptSnippet("u1");
    expect(snippet).toContain("自然风光");
  });

  it("衰减后的权重写回存储（SQLite 等值语义）", async () => {
    const clock = new FakeClock();
    const store = new InMemoryStore();
    const manager = new MemoryManager(store, config, clock, logger);
    await manager.add("u1", "偏好：登山", "test", 6);
    const before = (await store.listAll("u1"))[0]!.weight;

    clock.time += 30 * 86_400_000;
    await manager.list("u1");
    const after = (await store.listAll("u1"))[0]!.weight;

    expect(after).toBeLessThan(before);
    // 再推进一天再读：权重继续下降，说明上次的结果确实被持久化了。
    clock.time += 86_400_000;
    await manager.list("u1");
    expect((await store.listAll("u1"))[0]!.weight).toBeLessThan(after);
  });

  it("用户之间记忆隔离", async () => {
    const store = new InMemoryStore();
    const manager = new MemoryManager(store, config, new FakeClock(), logger);
    await manager.add("u1", "偏好：美食", "test", 6);
    await manager.add("u2", "偏好：博物馆", "test", 6);
    expect((await manager.list("u1")).map((i) => i.content).join()).toContain("美食");
    expect((await manager.list("u2")).map((i) => i.content).join()).not.toContain("美食");
  });
});
