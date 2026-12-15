/**
 * 模型层适配：把用户配置的 OpenAI 兼容接口（LLM_BASE_URL / LLM_API_KEY / LLM_MODEL_ID）
 * 接入 pi 的 ModelRuntime。
 *
 * 关键点：
 *  - 用 `openAICompletionsApi()` 作为 chat 实现，兼容任意 OpenAI 协议服务；
 *  - 模型对象是纯数据（Model），不依赖内置目录，也不需要联网刷新；
 *  - 凭据放在内存 CredentialStore 中，不往用户 home 目录写 auth.json；
 *  - 设置页热更新后调用本函数重建即可。
 */

import { InMemoryCredentialStore, createProvider, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AppConfig } from "../../config/index.ts";

export const PROVIDER_ID = "easytrip-llm";

function buildModel(config: AppConfig, role: "planner" | "collector"): Model<"openai-completions"> {
  const { settings } = config;
  const override = role === "planner" ? settings.planner_model_id : settings.collector_model_id;
  const id = (override || settings.openai_model || "gpt-4").trim();
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: PROVIDER_ID,
    baseUrl: settings.openai_base_url,
    input: ["text"],
    reasoning: false,
    contextWindow: 128_000,
    maxTokens: 16_384,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

export interface ModelRuntimeBundle {
  runtime: ModelRuntime;
  planner: Model<"openai-completions">;
  collector: Model<"openai-completions">;
}

export async function createModelRuntime(config: AppConfig): Promise<ModelRuntimeBundle> {
  const apiKey = config.settings.openai_api_key;
  const planner = buildModel(config, "planner");
  const collector = buildModel(config, "collector");

  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });

  runtime.registerNativeProvider(
    createProvider({
      id: PROVIDER_ID,
      name: "EasyTrip LLM",
      baseUrl: config.settings.openai_base_url,
      auth: {
        apiKey: {
          name: "EasyTrip LLM API key",
          resolve: async () => ({ auth: { apiKey }, source: "runtime settings" }),
        },
      },
      models: [planner, collector],
      api: openAICompletionsApi(),
    }),
  );

  if (apiKey) {
    try {
      await runtime.setRuntimeApiKey(PROVIDER_ID, apiKey);
    } catch {
      // 内存凭据存储失败不影响 resolve() 返回的 key。
    }
  }

  return { runtime, planner, collector };
}
