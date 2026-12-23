import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";

/**
 * 运行时配置：环境变量 + runtime_settings.json 覆盖。
 * 密钥对外返回时一律掩码，进程内部才使用真实值。
 */

const EnvSchema = z.object({
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(7860),
  LOG_LEVEL: z.string().default("info"),
  DATA_DIR: z.string().optional(),

  // LLM
  LLM_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  LLM_BASE_URL: z.string().optional(),
  OPENAI_BASE_URL: z.string().optional(),
  LLM_MODEL_ID: z.string().optional(),
  OPENAI_MODEL: z.string().optional(),
  LLM_TIMEOUT: z.coerce.number().int().positive().default(600),
  PLANNER_MODEL_ID: z.string().optional(),
  COLLECTOR_MODEL_ID: z.string().optional(),

  // 高德
  VITE_AMAP_WEB_KEY: z.string().optional(),
  VITE_AMAP_WEB_JS_KEY: z.string().optional(),
  AMAP_MCP_COMMAND: z.string().default("uvx"),
  AMAP_MCP_ARGS: z.string().default("amap-mcp-server"),
  AMAP_QPS: z.coerce.number().int().positive().default(3),
  AMAP_CACHE_ENABLED: z.enum(["true","false"]).default("true"),
  AMAP_L1_ENTRIES: z.coerce.number().int().min(0).max(10000).default(512),
  AMAP_RETRY_ATTEMPTS: z.coerce.number().int().min(1).default(2),
  AMAP_RETRY_BASE_MS: z.coerce.number().int().min(0).default(200),

  // 记忆
  ENABLE_USER_MEMORY: z.string().default("false"),
  MEMORY_THRESHOLD: z.coerce.number().default(2.0),
  MIN_INIT_WEIGHT: z.coerce.number().default(4.0),
  MEMORY_DECAY_FACTOR: z.coerce.number().default(0.97),
  MEMORY_MAX_RECALL: z.coerce.number().int().positive().default(10),
  MEMORY_MAX_SINGLE_CONTENT: z.coerce.number().int().positive().default(120),

  TRIP_CONTEXT_MODE: z.enum(["focused", "compact", "full"]).default("focused"),
  TRIP_AGENT_MODE: z.enum(["auto", "single", "multi"]).default("auto"),
  TRIP_SINGLE_AGENT: z.string().optional(),

  // 成本
  TASK_TOKEN_BUDGET: z.coerce.number().int().positive().default(400_000),

  CORS_ORIGINS: z
    .string()
    .default("http://localhost:5173,http://localhost:3000,http://127.0.0.1:5173,http://127.0.0.1:3000"),
});

export type AppConfig = ReturnType<typeof loadConfig>;

const RUNTIME_KEYS = [
  "vite_amap_web_key",
  "vite_amap_web_js_key",
  "openai_api_key",
  "openai_base_url",
  "openai_model",
  "planner_model_id",
  "collector_model_id",
] as const;
type RuntimeKey = (typeof RUNTIME_KEYS)[number];
type RuntimeSettings = Record<RuntimeKey, string>;
const SECRET_KEYS: ReadonlySet<RuntimeKey> = new Set(["openai_api_key", "vite_amap_web_key"]);
const MASK_CHAR = "\u2022";

function runtimeSettingsPath(dataDir: string): string {
  return resolve(dataDir, "runtime_settings.json");
}

function readRuntimeOverrides(dataDir: string): Partial<RuntimeSettings> {
  try {
    const path = runtimeSettingsPath(dataDir);
    if (!existsSync(path)) return {};
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const out: Partial<RuntimeSettings> = {};
    for (const key of RUNTIME_KEYS) {
      const value = raw[key];
      if (typeof value === "string") out[key] = value;
    }
    return out;
  } catch (error) {
    console.warn(`[config] 读取运行时配置失败，已回退环境变量: ${(error as Error).message}`);
    return {};
  }
}

export function maskSecret(value: string): string {
  if (!value) return "";
  if (value.length <= 8) return MASK_CHAR.repeat(8);
  return `${value.slice(0, 4)}${MASK_CHAR.repeat(8)}${value.slice(-4)}`;
}

/**
 * 创建配置对象。返回的对象是可变的：`applyRuntimeSettings` 会就地更新它，
 * 让设置页的修改热生效（对应旧版 config.py 的 update_runtime_settings）。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = EnvSchema.parse(env);
  const dataDir = resolve(parsed.DATA_DIR ?? resolve(process.cwd(), "data"));
  mkdirSync(dataDir, { recursive: true });

  const overrides = readRuntimeOverrides(dataDir);

  const settings: RuntimeSettings = {
    vite_amap_web_key: overrides.vite_amap_web_key ?? parsed.VITE_AMAP_WEB_KEY ?? "",
    vite_amap_web_js_key: overrides.vite_amap_web_js_key ?? parsed.VITE_AMAP_WEB_JS_KEY ?? "",
    openai_api_key:
      overrides.openai_api_key ?? parsed.LLM_API_KEY ?? parsed.OPENAI_API_KEY ?? "",
    openai_base_url:
      overrides.openai_base_url ?? parsed.LLM_BASE_URL ?? parsed.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
    openai_model: overrides.openai_model ?? parsed.LLM_MODEL_ID ?? parsed.OPENAI_MODEL ?? "gpt-4",
    planner_model_id: overrides.planner_model_id ?? parsed.PLANNER_MODEL_ID ?? "",
    collector_model_id: overrides.collector_model_id ?? parsed.COLLECTOR_MODEL_ID ?? "",
  };

  const config = {
    host: parsed.HOST,
    port: parsed.PORT,
    logLevel: parsed.LOG_LEVEL,
    dataDir,
    settings,
    amap: {
      mcpCommand: parsed.AMAP_MCP_COMMAND,
      mcpArgs: parsed.AMAP_MCP_ARGS.split(/\s+/).filter(Boolean),
      qps: parsed.AMAP_QPS,
      cacheEnabled: parsed.AMAP_CACHE_ENABLED === "true",
      capacity: parsed.AMAP_L1_ENTRIES,
      retryAttempts: parsed.AMAP_RETRY_ATTEMPTS,
      retryBaseMs: parsed.AMAP_RETRY_BASE_MS,
    },
    llm: {
      timeoutMs: parsed.LLM_TIMEOUT * 1000,
    },
    memory: {
      enabled: parsed.ENABLE_USER_MEMORY.toLowerCase() === "true",
      threshold: parsed.MEMORY_THRESHOLD,
      minInitWeight: parsed.MIN_INIT_WEIGHT,
      decayFactor: parsed.MEMORY_DECAY_FACTOR,
      maxRecall: parsed.MEMORY_MAX_RECALL,
      maxSingleContent: parsed.MEMORY_MAX_SINGLE_CONTENT,
    },
    contextMode: parsed.TRIP_CONTEXT_MODE,
    agentMode: parsed.TRIP_SINGLE_AGENT === "1" ? "single" as const : parsed.TRIP_AGENT_MODE,
    cost: {
      taskTokenBudget: parsed.TASK_TOKEN_BUDGET,
    },
    corsOrigins: parsed.CORS_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean),

    /** 对外（前端设置页）可见的配置：机密字段掩码。 */
    getPublicSettings(): RuntimeSettings {
      const out = { ...settings };
      for (const key of RUNTIME_KEYS) {
        if (SECRET_KEYS.has(key)) out[key] = maskSecret(out[key]);
      }
      return out;
    },

    /** 应用并持久化设置页提交的修改；掩码值视为"未修改"。 */
    applyRuntimeSettings(updates: Partial<Record<string, unknown>>): RuntimeSettings {
      const current = readRuntimeOverrides(dataDir);
      for (const key of RUNTIME_KEYS) {
        if (!(key in updates)) continue;
        const text = String(updates[key] ?? "").trim();
        if (text.includes(MASK_CHAR)) continue;
        current[key] = text;
        settings[key] = text;
      }
      const path = runtimeSettingsPath(dataDir);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(current, null, 2), "utf8");
      return config.getPublicSettings();
    },
  };

  return config;
}

export type { RuntimeSettings, RuntimeKey };
