import { pgRun, type Accounts } from "./accounts.ts";
import { Pool, type PoolClient } from "pg";
import { isDeepStrictEqual } from "node:util";
import type { TaskEvent, TripRequest } from "../../contracts/index.ts";
import { normalizeTripRequest } from "../../contracts/index.ts";
import type { TaskRecord, TaskRepository } from "../../ports/index.ts";
import { initialState, type Checkpoint } from "../../application/checkpoint.ts";
import { RetryError } from "../../application/plan-trip.ts";
import { applyEvent, assertTransition, isFinalStatus } from "./task-repository.ts";

const schema = `
CREATE TABLE IF NOT EXISTS trip_tasks (
 id text PRIMARY KEY, owner_id text NOT NULL, idem text, record jsonb NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT now(), seq bigint NOT NULL DEFAULT 1,
 checkpoint jsonb, lease uuid, expires timestamptz, runs int NOT NULL DEFAULT 0,
 UNIQUE(owner_id,idem)
);
CREATE INDEX IF NOT EXISTS trip_owner_recent ON trip_tasks(owner_id,updated_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS trip_recent ON trip_tasks(updated_at DESC,id DESC);
CREATE TABLE IF NOT EXISTS trip_events (
 task_id text REFERENCES trip_tasks(id), seq bigint, event jsonb NOT NULL,
 PRIMARY KEY(task_id,seq)
);
CREATE TABLE IF NOT EXISTS trip_outbox (
 task_id text PRIMARY KEY REFERENCES trip_tasks(id), due timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS trip_due ON trip_outbox(due);
`;

async function transaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const result = await fn(c);
    await c.query("COMMIT");
    return result;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

export class PgTasks implements TaskRepository {
  constructor(
    readonly db: Pool,
    private readonly token?: string,
    public accounts?: Accounts,
  ) {}

  async init() {
    await transaction(this.db, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(81452681)");
      await c.query(schema);
    });
  }

  async enqueue(id: string, request: TripRequest, key?: string, traceparent?:string): Promise<string> {
    return transaction(this.db, async (c) => {
      const event: TaskEvent = {
        task_id: id,
        status: "queued",
        stage: "submitted",
        progress: 0,
        message: "任务已提交，等待执行...",
        request_payload: request,
        at: Date.now(),
      };
      const record = applyEvent(null, id, event);
      const insert = await c.query(
        `INSERT INTO trip_tasks(id,owner_id,idem,record,checkpoint)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT(owner_id,idem) DO NOTHING RETURNING id`,
        [id, request.user_id, key, record, {...initialState(id, request),traceparent}],
      );
      if (!insert.rowCount) {
        const old = (
          await c.query("SELECT id,record FROM trip_tasks WHERE owner_id=$1 AND idem=$2", [request.user_id, key])
        ).rows[0];
        if (!isDeepStrictEqual(old.record.requestPayload, JSON.parse(JSON.stringify(request))))
          throw new RetryError(409, "该幂等键已用于不同的旅行需求");
        return old.id as string;
      }
      await this.accounts?.reserve(id, request.user_id, "plan", pgRun(c));
      await c.query("INSERT INTO trip_events VALUES ($1,1,$2)", [id, event]);
      await c.query("INSERT INTO trip_outbox(task_id) VALUES ($1)", [id]);
      return id;
    });
  }

  async create(id: string, payload: unknown) {
    await this.enqueue(id, normalizeTripRequest(payload));
    return (await this.get(id))!;
  }
  async get(id: string): Promise<TaskRecord | null> {
    return (await this.db.query("SELECT record FROM trip_tasks WHERE id=$1", [id])).rows[0]?.record ?? null;
  }
  async list(limit: number, owner?: string): Promise<TaskRecord[]> {
    if (owner) return (await this.db.query("SELECT record FROM trip_tasks WHERE owner_id=$1 ORDER BY updated_at DESC,id DESC LIMIT $2", [owner,limit])).rows.map(r=>r.record);
    const result = await this.db.query("SELECT record FROM trip_tasks ORDER BY updated_at DESC,id DESC LIMIT $1", [
      limit,
    ]);
    return result.rows.map((r) => r.record);
  }
  async snapshot(id: string) {
    return (await this.readSnapshot(id))?.snapshot ?? null;
  }
  async eventsAfter(id: string, seq: string) {
    return (
      await this.db.query("SELECT seq,event FROM trip_events WHERE task_id=$1 AND seq>$2 ORDER BY seq LIMIT 200", [
        id,
        seq,
      ])
    ).rows;
  }
  async readSnapshot(id: string) {
    const row = (await this.db.query("SELECT seq, record FROM trip_tasks WHERE id=$1", [id])).rows[0];
    if (!row) return null;
    const r: TaskRecord = row.record;
    const { taskId, createdAt, updatedAt, requestPayload, ...rest } = r;
    return {
      seq: String(row.seq),
      snapshot: {
        ...rest,
        task_id: taskId,
        created_at: createdAt,
        updated_at: updatedAt,
        request_payload: requestPayload,
      },
    };
  }
  // Queue recovery is driven by the durable outbox, never by the local startup scanner.
  async reconcileOnStartup() {
    return 0;
  }

  async claim(id: string, repair = false) {
    const token = crypto.randomUUID();
    const result = await this.db.query(
      `UPDATE trip_tasks SET lease=$2,
      expires=clock_timestamp()+interval '30 seconds', runs=runs+1
      WHERE id=$1 AND (lease IS NULL OR expires<=clock_timestamp())
      AND record->>'status'=ANY($3::text[]) RETURNING record,checkpoint,runs`,
      [id, token, repair ? ["partial"] : ["queued", "running"]],
    );
    if (!result.rowCount) return null;
    const row = result.rows[0];
    return {
      tasks: new PgTasks(this.db, token, this.accounts),
      record: row.record as TaskRecord,
      state: row.checkpoint as Checkpoint | null,
      resuming: row.runs > 1,
    };
  }

  async renew(id: string) {
    const result = await this.db.query(
      `UPDATE trip_tasks SET expires=clock_timestamp()+interval '30 seconds'
      WHERE id=$1 AND lease=$2 AND expires>clock_timestamp()`,
      [id, this.token],
    );
    return !!result.rowCount;
  }
  async release(id: string) {
    await this.db.query("UPDATE trip_tasks SET lease=NULL,expires=NULL WHERE id=$1 AND lease=$2", [
      id,
      this.token,
    ]);
  }
  async persist(id: string, state: Checkpoint) {
    const r = await this.db.query(
      `UPDATE trip_tasks SET checkpoint=$3
      WHERE id=$1 AND lease=$2 AND expires>clock_timestamp()`,
      [id, this.token, state],
    );
    if (!r.rowCount) throw Error("任务租约失效");
  }

  async append(id: string, input: Parameters<TaskRepository["append"]>[1]) {
    return transaction(this.db, async (c) => {
      const row = (
        await c.query(
          `SELECT record,checkpoint,lease,expires>clock_timestamp() AS active
        FROM trip_tasks WHERE id=$1 FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!row) return null;
      const current: TaskRecord = row.record;
      // Only an explicit API cancellation may invalidate an active worker.
      if (!this.token && input.status === "cancelled") {
        if (isFinalStatus(current.status)) return null;
        input = { ...input, usage: row.checkpoint?.usage };
      } else if (!this.token || this.token !== row.lease || !row.active) throw Error("任务租约失效");
      assertTransition(current.status, input.status);
      const event: TaskEvent = { ...input, task_id: id, at: input.at ?? Date.now() };
      const record = applyEvent(current, id, event)!;
      const done = isFinalStatus(record.status);
      const updated = await c.query(
        `UPDATE trip_tasks SET record=$2,seq=seq+1,updated_at=clock_timestamp()
        ${done ? ",checkpoint=NULL,lease=NULL,expires=NULL" : ""} WHERE id=$1 RETURNING seq`,
        [id, record],
      );
      await c.query("INSERT INTO trip_events VALUES ($1,$2,$3)", [id, updated.rows[0].seq, event]);
      if (done) await this.accounts?.settle(id, record.usage, pgRun(c));
      if (done) await c.query("DELETE FROM trip_outbox WHERE task_id=$1", [id]);
      return record;
    });
  }
  async cancel(id: string) {
    return !!(await this.append(id, {
      status: "cancelled",
      stage: "cancelled",
      progress: 100,
      message: "任务已取消",
    }));
  }

  // Claim a bounded batch. Recheck even acknowledged jobs until terminal, so Redis loss is recoverable.
  async due(): Promise<string[]> {
    const result = await this.db.query(`UPDATE trip_outbox SET due=now()+interval '10 seconds'
      WHERE task_id IN (SELECT task_id FROM trip_outbox WHERE due<=now()
        ORDER BY due LIMIT 50 FOR UPDATE SKIP LOCKED) RETURNING task_id`);
    return result.rows.map((r) => r.task_id);
  }
}
