import { describe, expect, it } from "vitest";
import { assertTransition, isFinalStatus, JsonlTaskRepository } from "../../src/adapters/persistence/task-repository.ts";
import { loadConfig } from "../../src/config/index.ts";
import { mkdtempSync, appendFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "easytrip-")) });

describe("任务状态机", () => {
  it("允许 queued -> running -> completed", () => {
    expect(() => assertTransition("queued", "running")).not.toThrow();
    expect(() => assertTransition("running", "completed")).not.toThrow();
  });

  it("拒绝 completed 之后的转移", () => {
    expect(() => assertTransition("completed", "running")).toThrow(/非法/);
  });

  it("终态判定", () => {
    expect(isFinalStatus("completed")).toBe(true);
    expect(isFinalStatus("running")).toBe(false);
  });
});

describe("JsonlTaskRepository（事件溯源）", () => {
  it("创建任务并追加事件后可从日志重放快照", async () => {
    const repo = new JsonlTaskRepository(config);
    const task = await repo.create("task-1", { city: "北京" });
    expect(task.status).toBe("queued");

    await repo.append("task-1", { status: "running", stage: "planning", progress: 30, message: "规划中" });
    await repo.append("task-1", {
      status: "running",
      stage: "collecting",
      progress: 40,
      message: "搜集景点",
      activity: { id: "a1", tool: "attraction_agent", label: "搜集景点", phase: "start", at: Date.now() },
    });
    await repo.append("task-1", {
      status: "completed",
      stage: "completed",
      progress: 100,
      message: "完成",
      result: { plan_id: "task-1", data: { city: "北京" } },
    });

    // 新实例 = 进程重启：从 JSONL 重放。
    const rebuilt = new JsonlTaskRepository(config);
    const snapshot = await rebuilt.snapshot("task-1");
    expect(snapshot?.status).toBe("completed");
    expect(snapshot?.activities).toHaveLength(1);
    expect(snapshot?.result).toEqual({ plan_id: "task-1", data: { city: "北京" } });
  });

  it("重启后未完成任务被标记为失败", async () => {
    const repo = new JsonlTaskRepository(config);
    await repo.create("task-2", {});
    await repo.append("task-2", { status: "running", stage: "planning", progress: 30, message: "规划中" });

    const count = await repo.reconcileOnStartup();
    expect(count).toBeGreaterThanOrEqual(1);
    const snapshot = await repo.snapshot("task-2");
    expect(snapshot?.status).toBe("failed");
  });

  it("坏行跳过：单行损坏不会让任务不可读", async () => {
    const repo = new JsonlTaskRepository(config);
    await repo.create("task-3", { city: "上海" });
    await repo.append("task-3", { status: "running", stage: "planning", progress: 30, message: "规划中" });
    // 模拟写到一半被杀的半行（保留换行，代表中段损坏）。
    appendFileSync(join(config.dataDir, "tasks", "task-3.events.jsonl"), '{"task_id":"task-3","status":"run\n', "utf8");
    await repo.append("task-3", { status: "completed", stage: "completed", progress: 100, message: "完成" });

    const rebuilt = new JsonlTaskRepository(config);
    const snapshot = await rebuilt.snapshot("task-3");
    expect(snapshot?.status).toBe("completed");
  });

  it("快照压缩：达到阈值后写入快照，且快照 + 增量重放结果一致", async () => {
    const repo = new JsonlTaskRepository(config, { snapshotEvery: 3 });
    await repo.create("task-4", {});
    for (let i = 0; i < 5; i += 1) {
      await repo.append("task-4", {
        status: i === 4 ? "completed" : "running",
        stage: i === 4 ? "completed" : "collecting",
        progress: (i + 1) * 10,
        message: `步骤 ${i}`,
        activity: { id: `a${i}`, tool: "t", label: "l", phase: "start", at: i },
      });
    }
    expect(existsSync(join(config.dataDir, "tasks", "task-4.snapshot.json"))).toBe(true);

    const rebuilt = new JsonlTaskRepository(config);
    const snapshot = await rebuilt.snapshot("task-4");
    expect(snapshot?.status).toBe("completed");
    expect(snapshot?.progress).toBe(50);
    expect(snapshot?.activities).toHaveLength(5);
  });
});
