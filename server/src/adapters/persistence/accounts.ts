import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";

export type Usage = { inputTokens: number; outputTokens: number };
type Kind = "plan" | "retry" | "chat" | "patch";
export type User = { id: string; username: string; role: "admin" | "user" };
type Sql = (query: string, args?: SQLInputValue[]) => Promise<Record<string, unknown>[]>;
export const pgRun =
  (client: PoolClient): Sql =>
  async (query, args = []) => {
    let n = 0;
    return (
      await client.query(
        query.replace(/\?/g, () => "$" + ++n),
        args,
      )
    ).rows;
  };
const schema = [
  "CREATE TABLE IF NOT EXISTS trip_accounts(id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, secret TEXT NOT NULL, role TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS trip_sessions(digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES trip_accounts(id), expires BIGINT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS trip_expiration ON trip_sessions(expires)",
  "CREATE TABLE IF NOT EXISTS trip_usage(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES trip_accounts(id), kind TEXT NOT NULL, day TEXT NOT NULL, created BIGINT NOT NULL, reserved BIGINT NOT NULL, settled INT NOT NULL DEFAULT 0, incoming BIGINT NOT NULL DEFAULT 0, outgoing BIGINT NOT NULL DEFAULT 0, rate_in DOUBLE PRECISION, rate_out DOUBLE PRECISION)",
  "CREATE INDEX IF NOT EXISTS trip_site_usage ON trip_usage(day)",
  "CREATE INDEX IF NOT EXISTS trip_daily ON trip_usage(user_id,day)",
  "CREATE INDEX IF NOT EXISTS trip_recent_usage ON trip_usage(user_id,created)",
  "CREATE INDEX IF NOT EXISTS trip_pending_usage ON trip_usage(user_id) WHERE settled=0",
];
const positive = z.coerce.number().int().positive().safe();
const rate = z.preprocess((x) => (x === "" ? undefined : x), z.coerce.number().finite().nonnegative().optional());
const limits = z.object({
  TRIP_DAILY_TOKENS: positive.default(1200000),
  TRIP_SITE_DAILY_TOKENS: z.preprocess((x) => (x === "" ? undefined : x), positive.optional()),
  TRIP_MAX_ACTIVE: positive.default(3),
  TRIP_CALLS_PER_MINUTE: positive.default(10),
  TRIP_INPUT_CNY_PER_M: rate,
  TRIP_OUTPUT_CNY_PER_M: rate,
});
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const derive = (password: string, salt: string) =>
  new Promise<Buffer>((ok, fail) =>
    scrypt(password, salt, 64, { N: 32768, maxmem: 64 * 1024 * 1024 }, (err, key) => (err ? fail(err) : ok(key))),
  );
const today = () => new Date().toISOString().slice(0, 10);
export const lifetime = 7 * 86400;
export class QuotaError extends Error {
  readonly statusCode = 429;
}

export class Accounts {
  private readonly db?: DatabaseSync;
  private readonly limits = limits.parse(process.env);
  private tail = Promise.resolve();
  constructor(
    dir: string,
    readonly budget: number,
    private pool?: Pool,
  ) {
    if (!pool) {
      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
      this.db = new DatabaseSync(resolve(dir, "accounts.sqlite"));
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;");
    }
  }
  close() {
    this.db?.close();
  }
  // SQLite must serialize the entire async transaction, including reads on the same connection.
  private async transaction<T>(fn: (sql: Sql) => Promise<T>): Promise<T> {
    if (this.pool) {
      const c = await this.pool.connect();
      try {
        await c.query("BEGIN");
        const result = await fn(pgRun(c));
        await c.query("COMMIT");
        return result;
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      } finally {
        c.release();
      }
    }
    const db = this.db!;
    const job = this.tail.then(async () => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = await fn(async (q, args = []) => db.prepare(q).all(...args));
        db.exec("COMMIT");
        return result;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    });
    this.tail = job.then(
      () => {},
      () => {},
    );
    return job;
  }
  async init() {
    await this.transaction(async (sql) => {
      if (this.pool) await sql("SELECT pg_advisory_xact_lock(81452682)");
      for (const q of schema) await sql(q);
    });
    const admin = process.env.TRIP_ADMIN_PASSWORD;
    if (admin && !(await this.find("admin"))) {
      if (admin.length < 12 || admin.length > 128) throw Error("管理员初始密码须为 12 至 128 个字符");
      await this.insert("admin", admin, "admin");
    }
  }
  private async find(name: string) {
    return (await this.transaction((sql) => sql("SELECT * FROM trip_accounts WHERE username=?", [name])))[0];
  }
  private async insert(username: string, password: string, role: User["role"]) {
    const salt = randomBytes(16).toString("hex");
    const secret = salt + ":" + (await derive(password, salt)).toString("hex");
    const id = randomUUID();
    const rows = await this.transaction((sql) =>
      sql("INSERT INTO trip_accounts VALUES(?,?,?,?) ON CONFLICT(username) DO NOTHING RETURNING id", [
        id,
        username,
        secret,
        role,
      ]),
    );
    return rows.length ? { id, username, role } : null;
  }
  async register(name: string, password: string) {
    if (name === "admin") return null;
    return this.insert(name, password, "user");
  }
  async login(username: string, password: string) {
    const row = await this.find(username);
    const [salt, key] = String(row?.secret ?? "missing:").split(":");
    const derived = await derive(password, salt!);
    if (!row || !timingSafeEqual(derived, Buffer.from(key!, "hex"))) return null;
    return { username, id: String(row.id), role: row.role as User["role"] };
  }
  async issue(id: string, previous?: string) {
    const token = randomBytes(32).toString("hex");
    await this.transaction(async (sql) => {
      await sql("DELETE FROM trip_sessions WHERE expires<=? OR digest=?", [Date.now(), hash(previous ?? "")]);
      await sql("INSERT INTO trip_sessions VALUES(?,?,?)", [hash(token), id, Date.now() + lifetime * 1000]);
    });
    return token;
  }
  async current(token?: string) {
    if (!token) return null;
    const rows = await this.transaction((sql) =>
      sql(
        "SELECT id,username,role FROM trip_sessions JOIN trip_accounts ON id=user_id WHERE digest=? AND expires>?",
        [hash(token), Date.now()],
      ),
    );
    return (rows[0] as User | undefined) ?? null;
  }
  async revoke(token: string) {
    await this.transaction((sql) => sql("DELETE FROM trip_sessions WHERE digest=?", [hash(token)]));
  }
  private async stats(sql: Sql, user: string, day: string) {
    const [r] = await sql(
      `SELECT SUM(incoming+outgoing) AS used,
   SUM(CASE WHEN settled=0 THEN reserved ELSE 0 END) AS held,
   SUM(CASE WHEN settled=2 OR ((rate_in IS NULL OR rate_out IS NULL) AND incoming+outgoing>0) THEN 1 ELSE 0 END) AS missing,
   SUM(incoming*rate_in+outgoing*rate_out) AS cost FROM trip_usage WHERE user_id=? AND day=?`,
      [user, day],
    );
    const limit = this.limits.TRIP_DAILY_TOKENS,
      used = Number(r!.used),
      held = Number(r!.held);
    const priced = this.limits.TRIP_INPUT_CNY_PER_M != null && this.limits.TRIP_OUTPUT_CNY_PER_M != null;
    return {
      day,
      limit,
      used,
      held,
      remaining: Math.max(0, limit - used - held),
      estimatedCny: priced && !Number(r!.missing) ? Number(r!.cost) / 1e6 : null,
    };
  }
  private async expire(sql: Sql, user: string) {
    // A crashed synchronous handler cannot report usage. Keep its full hold as a conservative charge.
    await sql(
      "UPDATE trip_usage SET incoming=reserved,settled=2 WHERE user_id=? AND kind<>'plan' AND settled=0 AND created<?",
      [user, Date.now() - 3600000],
    );
  }
  summary(user: string) {
    return this.transaction(async (sql) => {
      await this.expire(sql, user);
      return this.stats(sql, user, today());
    });
  }
  async reserve(id: string, user: string, kind: Kind = "plan", sql?: Sql): Promise<void> {
    if (!sql) return this.transaction((run) => this.reserve(id, user, kind, run));
    const siteLimit = this.limits.TRIP_SITE_DAILY_TOKENS;
    // Enable global serialization only when the deployment has a shared cap.
    if (this.pool && siteLimit) await sql("SELECT pg_advisory_xact_lock(81452683)");
    if (this.pool) await sql("SELECT id FROM trip_accounts WHERE id=? FOR UPDATE", [user]);
    await this.expire(sql, user);
    const day = today(),
      now = Date.now(),
      limits = this.limits;
    const [r] = await sql("SELECT COUNT(*) AS active FROM trip_usage WHERE user_id=? AND settled=0", [user]);
    if (Number(r!.active) >= limits.TRIP_MAX_ACTIVE) throw new QuotaError("同时运行的任务过多，请稍后重试");
    const [recent] = await sql("SELECT COUNT(*) AS n FROM trip_usage WHERE user_id=? AND created>?", [
      user,
      now - 60000,
    ]);
    if (Number(recent!.n) >= limits.TRIP_CALLS_PER_MINUTE) throw new QuotaError("模型请求过于频繁，请稍后重试");
    const hold = kind === "chat" ? Math.min(32768, this.budget) : this.budget;
    if ((await this.stats(sql, user, day)).remaining < hold)
      throw new QuotaError("今日可用额度不足，本次需要预留 " + hold + " Token");
    if (siteLimit) {
      const [site] = await sql(
        "SELECT SUM(CASE WHEN settled=0 THEN reserved ELSE incoming+outgoing END) AS total FROM trip_usage WHERE day=?",
        [day],
      );
      if (Number(site!.total) + hold > siteLimit) throw new QuotaError("今日全站模型额度不足");
    }
    await sql(
      "INSERT INTO trip_usage(id,user_id,kind,day,created,reserved,rate_in,rate_out) VALUES(?,?,?,?,?,?,?,?)",
      [id, user, kind, day, now, hold, limits.TRIP_INPUT_CNY_PER_M ?? null, limits.TRIP_OUTPUT_CNY_PER_M ?? null],
    );
  }
  async settle(id: string, usage?: Usage, sql?: Sql): Promise<void> {
    if (!sql) return this.transaction((run) => this.settle(id, usage, run));
    await sql("UPDATE trip_usage SET settled=1,incoming=?,outgoing=? WHERE id=? AND settled<>1", [
      usage?.inputTokens ?? 0,
      usage?.outputTokens ?? 0,
      id,
    ]);
  }
  async reconcile(tasks: { get(id: string): Promise<{ status: string; usage?: Usage } | null> }) {
    const pending = await this.transaction((sql) =>
      sql("SELECT id FROM trip_usage WHERE kind='plan' AND settled=0"),
    );
    for (const { id } of pending) {
      const task = await tasks.get(String(id));
      if (!task || !["queued", "running"].includes(task.status)) await this.settle(String(id), task?.usage);
    }
  }
  async meter<T>(user: string, kind: Exclude<Kind, "plan">, work: (report: (delta: Usage) => void) => Promise<T>) {
    const id = randomUUID(),
      usage = { inputTokens: 0, outputTokens: 0 };
    await this.reserve(id, user, kind);
    try {
      return await work((delta) => {
        usage.inputTokens += delta.inputTokens;
        usage.outputTokens += delta.outputTokens;
      });
    } finally {
      await this.settle(id, usage);
    }
  }
}
