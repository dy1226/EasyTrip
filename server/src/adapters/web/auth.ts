import cookie from "@fastify/cookie";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { TaskRepository } from "../../ports/index.ts";
import { Accounts, lifetime, type User } from "../persistence/accounts.ts";

const name = "easytrip_session";
const credentials = z
  .object({
    username: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9_-]{3,32}$/),
    password: z.string().min(12).max(128),
  })
  .strict();
const identities = new WeakMap<FastifyRequest, User>();
export const owner = (request: FastifyRequest) => identities.get(request)?.id;

export async function registerAuth(
  app: FastifyInstance,
  accounts: Accounts | undefined,
  tasks: TaskRepository,
  origins: string[],
) {
  if (!accounts) {
    app.get("/api/auth/me", async () => ({ enabled: false }));
    return;
  }
  await app.register(cookie);
  const signup = process.env.TRIP_ALLOW_SIGNUP !== "false";
  const secure = process.env.TRIP_COOKIE_SECURE === "true";
  const attempts = new Map<string, { until: number; count: number }>();
  const sockets = new Map<string, Set<{ close(): void }>>();
  function disconnect(token: string) {
    for (const socket of sockets.get(token) ?? []) socket.close();
  }
  app.addHook("preHandler", async (req, reply) => {
    const path = req.routeOptions.url;
    if (!path?.startsWith("/api/") || path === "/api/health" || req.method === "OPTIONS") return;
    reply.header("Cache-Control", "no-store");
    const origin = req.headers.origin;
    if (origin && origin !== (secure ? "https" : req.protocol) + "://" + req.host && !origins.includes(origin))
      return reply.code(403).send({ success: false, message: "不受信任的来源" });
    if (path.startsWith("/api/auth/")) return;
    const user = await accounts.current(req.cookies[name]);
    if (!user) return reply.code(401).send({ success: false, message: "请先登录" });
    identities.set(req, user);
    if (path === "/api/settings" && user.role !== "admin")
      return reply.code(403).send({ success: false, message: "需要管理员权限" });
    const params = req.params as Record<string, string>;
    const id = params.taskId ?? params.planId;
    if (id !== undefined) {
      const task = z.string().uuid().safeParse(id).success ? await tasks.get(id) : null;
      if ((task?.requestPayload as { user_id?: string } | undefined)?.user_id !== user.id)
        return reply.code(404).send({ success: false, message: "任务不存在" });
    }
    if (path !== "/api/settings") {
      (req.query as Record<string, string>).user_id = user.id;
      if (req.method === "POST") {
        if (req.body != null && (typeof req.body !== "object" || Array.isArray(req.body)))
          return reply.code(400).send({ success: false, message: "需要 JSON 对象" });
        req.body = { ...(req.body as object), user_id: user.id };
      }
    }
  });
  app.get("/api/auth/me", async (req) => {
    const user = await accounts.current(req.cookies[name]);
    return { enabled: true, signup, user, usage: user ? await accounts.summary(user.id) : null };
  });
  let busy = 0;
  for (const action of ["login", "register"]) {
    app.post("/api/auth/" + action, async (req, reply) => {
      if (action === "register" && !signup) return reply.code(403).send({ message: "注册已关闭" });
      const now = Date.now();
      for (const [ip, a] of attempts) if (a.until <= now) attempts.delete(ip);
      const a = attempts.get(req.ip) ?? { count: 0, until: now + 60000 };
      attempts.set(req.ip, a);
      if (++a.count > 15 || busy >= 4) return reply.code(429).send({ message: "尝试过于频繁，请稍后重试" });
      const data = credentials.safeParse(req.body);
      if (!data.success)
        return reply.code(400).send({ message: "用户名限 3–32 位字母、数字、下划线或短横线，密码需 12–128 位" });
      const { username, password } = data.data;
      busy++;
      try {
        const user = await (action === "register"
          ? accounts.register(username, password)
          : accounts.login(username, password));
        if (!user)
          return reply
            .code(action === "register" ? 409 : 401)
            .send({ message: action === "register" ? "用户名不可用" : "用户名或密码错误" });
        const old = req.cookies[name];
        const token = await accounts.issue(user.id, old);
        if (old) disconnect(old);
        reply.setCookie(name, token, {
          httpOnly: true,
          sameSite: "lax",
          secure: secure || req.protocol === "https",
          path: "/",
          maxAge: lifetime,
        });
        return { success: true, user };
      } finally {
        busy--;
      }
    });
  }
  app.post("/api/auth/logout", async (req, reply) => {
    const token = req.cookies[name];
    if (token) {
      await accounts.revoke(token);
      disconnect(token);
    }
    reply.clearCookie(name, { path: "/" });
    return { success: true };
  });
  return (request: FastifyRequest, socket: { close(): void; once(event: "close", fn: () => void): unknown }) => {
    const token = request.cookies[name]!;
    const group = sockets.get(token) ?? new Set();
    sockets.set(token, group);
    group.add(socket);
    const timer = setInterval(async () => {
      try {
        if (!(await accounts.current(token))) socket.close();
      } catch {
        socket.close();
      }
    }, 15000);
    timer.unref();
    socket.once("close", () => {
      clearInterval(timer);
      group.delete(socket);
      if (!group.size) sockets.delete(token);
    });
  };
}
