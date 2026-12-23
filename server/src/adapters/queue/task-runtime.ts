import { Queue, Worker } from "bullmq";
import { Pool } from "pg";
import { normalizeTripRequest } from "../../contracts/index.ts";
import { validateResume } from "../../application/checkpoint.ts";
import { validateTripRequest } from "../../domain/itinerary.ts";
import { PlanTripUseCase, RetryError, type PlanTripDeps } from "../../application/plan-trip.ts";
import { PgTasks } from "../persistence/pg-tasks.ts";

type PlanDeps = Omit<PlanTripDeps, "tasks" | "publish" | "checkpoints">;

export class TaskRuntime {
  readonly tasks: PgTasks;
  private queue?: Queue;
  private worker?: Worker;
  private timer?: NodeJS.Timeout;
  private sending?: Promise<void>;
  private active = new Set<PlanTripUseCase>();
  private stopping = false;

  constructor(
    databaseUrl: string,
    private redisUrl: string,
    private deps: PlanDeps,
    private queueName = "easytrip-plan",
  ) {
    const pool = new Pool({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 4000,
      statement_timeout: 8000,
    });
    pool.on("error", (err) => console.error("[tasks] PostgreSQL", err.message));
    this.tasks = new PgTasks(pool);
  }

  async start(role: "api" | "worker", concurrency = 3) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64)
      throw Error("Worker 并发量应为 1 至 64");
    await this.tasks.init();
    const connection = { url: this.redisUrl };
    if (role === "worker") {
      this.worker = new Worker(this.queueName, (job) => this.run(job.data.taskId), { connection, concurrency });
      this.worker.on("error", (err) => console.error("[worker]", err.message));
      this.worker.on("failed", (job, err) => console.warn("[worker] delivery failed", job?.id, err.message));
    } else {
      this.queue = new Queue(this.queueName, { connection: { ...connection, maxRetriesPerRequest: 1 } });
      this.queue.on("error", (err) => console.error("[outbox] Redis", err.message));
      const tick = () => {
        if (this.sending || this.stopping) return;
        this.sending = this.dispatch()
          .catch((err) => console.error("[outbox]", err.message))
          .finally(() => {
            this.sending = undefined;
          });
      };
      this.timer = setInterval(tick, 500);
      tick();
    }
  }

  async dispatch() {
    const ids = await this.tasks.due();
    if (!ids.length) return;
    await this.queue!.addBulk(
      ids.map((taskId) => ({
        name: "plan",
        data: { taskId },
        opts: {
          jobId: taskId,
          removeOnComplete: true,
          removeOnFail: true,
          attempts: 3,
          backoff: { type: "exponential", delay: 1000 },
        },
      })),
    );
  }

  async retryDay(id: string, index: number, version: number, user: string, traceparent?:string, report?:(delta:{inputTokens:number;outputTokens:number})=>void) {
    const record = await this.tasks.get(id);
    if (!record || normalizeTripRequest(record.requestPayload).user_id !== user)
      throw new RetryError(404, "行程不存在");
    const claim = await this.tasks.claim(id, true);
    if (!claim) throw new RetryError(409, "该行程正在修复或已更新");
    return this.withLease(id, claim.tasks, (plan) => plan.retryDay(id, index, version, user,traceparent,report));
  }

  async run(id: string) {
    if (this.stopping) return;
    const claim = await this.tasks.claim(id);
    if (!claim) return;
    const { tasks, state, record, resuming } = claim;
    await this.withLease(id, tasks, async (plan) => {
      const request = normalizeTripRequest(record.requestPayload);
      try {
        if (!state) throw Error("检查点缺失");
        validateResume(state, id, request);
        if (validateTripRequest(request).length) throw Error("原始请求无效");
      } catch {
        await tasks.append(id, {
          status: "failed",
          stage: "failed",
          progress: 100,
          message: "检查点无效、过期或恢复次数耗尽，请重新规划",
          usage: state?.usage,
        });
        return;
      }
      if (resuming) {
        state.resumes++;
        await tasks.persist(id, state);
      }
      await plan.execute(id, request, state);
    });
  }

  private async withLease<T>(id: string, tasks: PgTasks, execute: (plan: PlanTripUseCase) => Promise<T>) {
    const plan = new PlanTripUseCase({
      ...this.deps,
      tasks,
      publish: () => {},
      persist: tasks.persist.bind(tasks),
    });
    this.active.add(plan);
    let checking = false;
    const pulse = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        if (!(await tasks.renew(id))) plan.pauseForShutdown();
      } catch {
        plan.pauseForShutdown();
      } finally {
        checking = false;
      }
    }, 3000);
    try {
      if (this.stopping) throw Error("服务关闭中");
      return await execute(plan);
    } finally {
      clearInterval(pulse);
      this.active.delete(plan);
      await tasks.release(id);
    }
  }

  async close() {
    this.stopping = true;
    clearInterval(this.timer);
    for (const plan of this.active) plan.pauseForShutdown();
    await this.worker?.close();
    await this.queue?.close();
    await this.sending;
    await this.tasks.db.end();
  }
}
