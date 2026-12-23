import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "./app.ts";

/**
 * 本地开发时加载 .env：优先仓库根目录，其次 server/ 目录。
 * 已存在的进程环境变量不会被覆盖（Docker / CI 依旧以真实环境为准）。
 */
function loadDotEnv(): void {
  const loadEnvFile = (process as unknown as { loadEnvFile?: (path: string) => void }).loadEnvFile;
  if (typeof loadEnvFile !== "function") return;
  for (const candidate of [resolve(process.cwd(), ".env"), resolve(process.cwd(), "..", ".env")]) {
    if (existsSync(candidate)) {
      loadEnvFile(candidate);
      return;
    }
  }
}

loadDotEnv();

const context = await createApp();
const { app, config } = context;

try {
  if (process.env.TRIP_ROLE === "worker") console.log("[easytrip] 规划 Worker 已启动");
  else {
    await app.listen({ host: config.host, port: config.port });
    console.log(`[easytrip] 服务已启动: http://${config.host}:${config.port}`);
  }
} catch (error) {
  console.error("[easytrip] 启动失败", error);
  await context.close();
  process.exit(1);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void context.close().finally(() => process.exit(0));
  });
}
