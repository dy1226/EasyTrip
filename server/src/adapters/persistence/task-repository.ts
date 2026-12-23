/**
 * 任务仓库：内存索引 + JSONL 事件日志（事件溯源）。
 *
 * 旧版把整个任务快照反复覆盖写到 `{task_id}.json`，WS 事件与磁盘状态是两套东西。
 * 这里改成"事件是唯一事实来源"：
 *  - 每次状态变化 append 一行到 `data/tasks/{taskId}.events.jsonl`；
 *  - 任务快照由事件重放得出（进程重启后也能重建）；
 *  - WebSocket 推送的正是这些事件，重连时先发快照再订阅增量。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  Activity,
  TaskEvent,
  TaskSnapshot,
  TaskStage,
  TaskStatus,
} from "../../contracts/index.ts";
import type { TaskRecord, TaskRepository } from "../../ports/index.ts";
import type { AppConfig } from "../../config/index.ts";

const FINAL_STATUSES: ReadonlySet<TaskStatus> = new Set(["completed", "partial", "failed", "cancelled"]);

export const isFinalStatus = (status: TaskStatus): boolean => FINAL_STATUSES.has(status);

/** 状态机：集中定义合法转移，非法转移直接抛错。 */
const ALLOWED_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  queued: ["running", "cancelled", "failed"],
  running: ["running", "completed", "partial", "failed", "cancelled"],
  partial: ["completed"],
  completed: [],
  failed: ["running"], // 允许重启后人工重跑
  cancelled: [],
};

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (from === to) return;
  if (!ALLOWED_TRANSITIONS[from].includes(to)) {
    throw new Error(`非法任务状态转移: ${from} -> ${to}`);
  }
}

type AppendInput = Omit<TaskEvent, "task_id" | "at"> & { at?: number };

export class JsonlTaskRepository implements TaskRepository {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly dir: string;
  private readonly missingNewline = new Set<string>();
  /** 每个任务已追加的事件数（用于决定何时写快照）。 */
  private readonly eventCounts = new Map<string, number>();
  /** 每 N 条事件写一次快照；重放从最近的快照开始。 */
  private readonly snapshotEvery: number;

  constructor(private readonly config: AppConfig, options: { snapshotEvery?: number } = {}) {
    this.dir = resolve(config.dataDir, "tasks");
    this.snapshotEvery = options.snapshotEvery ?? 50;
    mkdirSync(this.dir, { recursive: true });
  }

  private filePath(taskId: string): string {
    return resolve(this.dir, `${taskId}.events.jsonl`);
  }

  private snapshotPath(taskId: string): string {
    return resolve(this.dir, `${taskId}.snapshot.json`);
  }

  private loadSnapshot(taskId: string): { record: TaskRecord; eventCount: number } | null {
    const path = this.snapshotPath(taskId);
    if (!existsSync(path)) return null;
    try {
      return JSON.parse(readFileSync(path, "utf8")) as { record: TaskRecord; eventCount: number };
    } catch {
      return null;
    }
  }

  /** 原子写快照：先写临时文件再 rename，避免读到半份快照。 */
  private writeSnapshot(taskId: string, record: TaskRecord, eventCount: number): void {
    const target = this.snapshotPath(taskId);
    const tmp = `${target}.tmp`;
    writeFileSync(tmp, JSON.stringify({ record, eventCount }), "utf8");
    renameSync(tmp, target);
  }

  private replay(taskId: string): TaskRecord | null {
    const path = this.filePath(taskId);
    if (!existsSync(path)) return null;

    // 容错解析：单行损坏（例如进程在写入中途被杀）不应让整个任务不可读。
    const raw = readFileSync(path, "utf8");
    if (raw && !raw.endsWith("\n")) this.missingNewline.add(taskId);
    const lines = raw.split("\n").filter(Boolean);
    const events: TaskEvent[] = [];
    let skipped = 0;
    for (const line of lines) {
      try {
        events.push(JSON.parse(line) as TaskEvent);
      } catch {
        skipped += 1;
      }
    }
    if (skipped > 0) {
      console.warn(`[task-repo] ${taskId} 有 ${skipped} 行事件无法解析，已跳过`);
    }

    const snapshot = this.loadSnapshot(taskId);
    let record: TaskRecord | null = snapshot?.record ?? null;
    for (const event of events.slice(snapshot?.eventCount ?? 0)) {
      record = applyEvent(record, taskId, event);
    }
    this.eventCounts.set(taskId, events.length);
    return record;
  }

  private appendLine(event: TaskEvent): void {
    const prefix = this.missingNewline.has(event.task_id) ? "\n" : "";
    appendFileSync(this.filePath(event.task_id), `${prefix}${JSON.stringify(event)}\n`, "utf8");
    this.missingNewline.delete(event.task_id);
    this.eventCounts.set(event.task_id, (this.eventCounts.get(event.task_id) ?? 0) + 1);
  }

  async create(taskId: string, requestPayload: unknown): Promise<TaskRecord> {
    const now = Date.now();
    const event: TaskEvent = {
      task_id: taskId,
      status: "queued",
      stage: "submitted",
      progress: 0,
      message: "任务已提交，等待执行...",
      request_payload: requestPayload,
      at: now,
    };
    this.appendLine(event);
    const record = applyEvent(null, taskId, event)!;
    this.tasks.set(taskId, record);
    return record;
  }

  async append(taskId: string, input: AppendInput): Promise<TaskRecord | null> {
    const current = this.tasks.get(taskId) ?? this.replay(taskId);
    if (!current) return null;
    const nextStatus = input.status ?? current.status;
    assertTransition(current.status, nextStatus);

    const event: TaskEvent = { task_id: taskId, ...input, status: nextStatus, at: input.at ?? Date.now() };
    this.appendLine(event);
    const updated = applyEvent(current, taskId, event)!;
    this.tasks.set(taskId, updated);
    const count = this.eventCounts.get(taskId) ?? 0;
    if (this.snapshotEvery > 0 && count > 0 && count % this.snapshotEvery === 0) {
      this.writeSnapshot(taskId, updated, count);
    }
    return updated;
  }

  async get(taskId: string): Promise<TaskRecord | null> {
    return this.tasks.get(taskId) ?? this.replay(taskId);
  }

  async snapshot(taskId: string): Promise<TaskSnapshot | null> {
    const record = await this.get(taskId);
    if (!record) return null;
    return {
      task_id: record.taskId,
      status: record.status,
      stage: record.stage,
      progress: record.progress,
      message: record.message,
      activities: record.activities,
      usage: record.usage,
      result: record.result,
      error: record.error,
      request_payload: record.requestPayload,
      created_at: record.createdAt,
      updated_at: record.updatedAt,
    };
  }

  async list(limit: number, owner?: string): Promise<TaskRecord[]> {
    const files = readdirSync(this.dir)
      .filter((name) => name.endsWith(".events.jsonl"))
      .map((name) => resolve(this.dir, name));
    // 先按快照/日志的修改时间排序，只需要最近的 limit 条时避免全量重放。
    const candidates = files
      .map((file) => {
        const taskId = file.split(/[\\/]/).pop()!.replace(".events.jsonl", "");
        const snapshot = this.loadSnapshot(taskId);
        const mtime = statSync(existsSync(this.snapshotPath(taskId)) ? this.snapshotPath(taskId) : file).mtimeMs;
        return { taskId, updatedAt: snapshot?.record.updatedAt ?? mtime };
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, owner ? undefined : limit);

    const records: TaskRecord[] = [];
    for (const { taskId } of candidates) {
      const record = this.tasks.get(taskId) ?? this.replay(taskId);
      if (record && (!owner || (record.requestPayload as { user_id?: string })?.user_id === owner)) records.push(record);
      if (records.length >= limit) break;
    }
    return records.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** 未配置检查点的旧调用方使用。正式启动由 PlanTripUseCase 负责恢复。 */
  async reconcileOnStartup(): Promise<number> {
    let count = 0;
    for (const record of await this.list(Number.MAX_SAFE_INTEGER)) {
      if (isFinalStatus(record.status)) continue;
      await this.append(record.taskId, {
        status: "failed",
        stage: "failed",
        progress: 100,
        message: "服务已重启，未完成的任务已中止，请重新生成。",
        error: "服务已重启，未完成的任务已中止，请重新生成。",
      });
      count += 1;
    }
    return count;
  }
}

/** 事件重放：把一条事件应用到任务记录上。 */
export function applyEvent(record: TaskRecord | null, taskId: string, event: TaskEvent): TaskRecord | null {
  const now = event.at;
  const base: TaskRecord =
    record ?? {
      taskId,
      status: "queued",
      stage: "submitted",
      progress: 0,
      message: "",
      activities: [],
      createdAt: now,
      updatedAt: now,
    };

  const activities: Activity[] = [...base.activities];
  if (event.activity) {
    if (event.activity.phase === "start") {
      activities.push(event.activity);
    } else {
      const index = activities.findIndex((item) => item.id === event.activity!.id);
      const merged = { ...(index >= 0 ? activities[index] : {}), ...event.activity };
      if (index >= 0) activities[index] = merged;
      else activities.push(merged);
    }
  }

  return {
    ...base,
    status: event.status,
    stage: event.stage as TaskStage,
    progress: event.progress,
    message: event.message,
    activities: activities.slice(-200),
    usage: event.usage ?? base.usage,
    result: event.result !== undefined ? event.result : base.result,
    error: event.error ?? base.error,
    requestPayload: event.request_payload ?? base.requestPayload,
    updatedAt: now,
  };
}
