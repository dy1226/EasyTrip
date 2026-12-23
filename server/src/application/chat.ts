/**
 * 对话用例：围绕已生成的行程回答用户问题，并支持局部修改计划。
 *
 * 与旧版（完全无状态、历史由前端回传）的区别：
 *  - 会话与消息持久化在 ConversationStore（SQLite），按 user_id 隔离；
 *  - 请求带 conversation_id 时续接该会话，不带则新建；
 *  - mode = "patch" 时，agent 可以调用 patch_trip_plan 工具局部修改计划，
 *    返回值里带回修改后的计划。
 */

import { historyText } from "../adapters/pi/context.ts";
import type { TripRequest } from "../contracts/index.ts";
import type { AppConfig } from "../config/index.ts";
import type { ChatMessageRecord, ConversationStore, Logger } from "../ports/index.ts";
import { CHAT_SYSTEM_PROMPT } from "../adapters/pi/prompts.ts";
import { createModelRuntime } from "../adapters/pi/model-runtime.ts";

export interface ChatDeps {
  config: AppConfig;
  logger: Logger;
  conversations?: ConversationStore;
  /** 对话式补丁：存在时 mode="patch" 可用。 */
  patchPlan?: (input: {
    onUsage?: ChatPayload["onUsage"];
    signal?: AbortSignal;
    request?: TripRequest;
    plan: unknown;
    message: string;
    history: ChatMessageRecord[];
  }) => Promise<{ reply: string; plan: unknown | null }>;
}

export interface ChatPayload {
  onUsage?: (delta:{inputTokens:number;outputTokens:number})=>void;
  message: string;
  plan_id?: string;
  request?: TripRequest;
  plan?: unknown;
  history?: unknown[];
  language?: string;
  user_id?: string;
  conversation_id?: string;
  mode?: "chat" | "patch";
}

export interface ChatResult {
  success: boolean;
  response: string;
  conversation_id?: string;
  plan?: unknown;
}

/** 把计划压缩成模型可读的文本（避免把整份 JSON 塞进上下文）。 */
export function summarizePlan(plan: unknown): string {
  if (!plan || typeof plan !== "object") return "";
  const data = plan as {
    city?: string;
    start_date?: string;
    end_date?: string;
    days?: Array<{ date?: string; city?: string; attractions?: Array<{ name?: string }>; hotel?: { name?: string } }>;
    budget?: { total?: number };
  };
  const lines = [`城市：${data.city ?? ""}，${data.start_date ?? ""} 至 ${data.end_date ?? ""}`];
  for (const day of data.days ?? []) {
    const attractions = (day.attractions ?? []).map((a) => a.name).filter(Boolean).join("、");
    lines.push(`${day.date ?? ""} ${day.city ?? ""}：${attractions || "无景点"}${day.hotel?.name ? `；住宿 ${day.hotel.name}` : ""}`);
  }
  if (data.budget?.total) lines.push(`总预算约 ${data.budget.total} 元`);
  return lines.join("\n");
}

export function createChatUseCase(deps: ChatDeps) {
  return async (payload: ChatPayload): Promise<ChatResult> => {
    const { config, logger, conversations } = deps;

    // 1. 会话：有 conversation_id 则续接（并校验归属），否则新建。
    let conversationId = payload.conversation_id;
    if (conversations && payload.user_id) {
      if (conversationId) {
        const existing = await conversations.getConversation(payload.user_id, conversationId);
        if (!existing) return { success: false, response: "对话不存在或无权访问" };
      } else {
        const created = await conversations.createConversation(payload.user_id);
        conversationId = created.id;
      }
    }

    // 2. 历史：优先服务端，其次前端回传（兼容旧客户端）。
    let history: ChatMessageRecord[] = [];
    if (conversations && conversationId && payload.user_id) {
      history = await conversations.listMessages(payload.user_id, conversationId, 8);
    } else if (Array.isArray(payload.history)) {
      history = payload.history
        .filter((item): item is ChatMessageRecord =>
          Boolean(item) &&
          typeof (item as { content?: unknown }).content === "string" &&
          ["user", "assistant"].includes(String((item as { role?: unknown }).role)),
        )
        .slice(-8)
        .map((item) => ({ role: item.role, content: item.content, at: Date.now() }));
    }

    const record = async (message: ChatMessageRecord) => {
      if (conversations && conversationId && payload.user_id) {
        await conversations.appendMessage(payload.user_id, conversationId, message);
      }
    };
    await record({ role: "user", content: payload.message, at: Date.now() });

    // 3. 局部修改计划：交给 patch agent（带 patch_trip_plan 工具）。
    if (payload.mode === "patch" && deps.patchPlan && payload.plan) {
      try {
        const { reply, plan } = await deps.patchPlan({
          onUsage: payload.onUsage,
          signal: AbortSignal.timeout(240_000),
          request: payload.request,
          plan: payload.plan,
          message: payload.message,
          history,
        });
        await record({ role: "assistant", content: reply, at: Date.now() });
        return { success: true, response: reply, conversation_id: conversationId, plan: plan ?? undefined };
      } catch (error) {
        logger.error(`[chat:patch] 失败: ${(error as Error).message}`);
        return {
          success: false,
          response: `修改失败：${(error as Error).message}`,
          conversation_id: conversationId,
        };
      }
    }

    // 4. 普通问答。
    if (!config.settings.openai_api_key) {
      return { success: true, response: "尚未配置大模型密钥，请在设置中填写后再对话。", conversation_id: conversationId };
    }
    try {
      const models = await createModelRuntime(config);
      const planText = summarizePlan(payload.plan);
      const system = planText ? `${CHAT_SYSTEM_PROMPT}\n\n【当前行程】\n${planText}` : CHAT_SYSTEM_PROMPT;

      const transcript = config.contextMode !== "full" ? historyText(history) : history
        .map((item) => `${item.role === "assistant" ? "助手" : "用户"}：${item.content}`)
        .join("\n");
      const userText = transcript ? `【此前对话】\n${transcript}\n\n【新问题】\n${payload.message}` : payload.message;
      const response = await models.runtime.completeSimple(
        models.planner,
        {
          systemPrompt: system,
          messages: [{ role: "user" as const, content: [{ type: "text" as const, text: userText }], timestamp: Date.now() }],
        },
        { maxTokens: 2048, signal: AbortSignal.timeout(240_000) },
      );
      if(response.usage) payload.onUsage?.({
        inputTokens: response.usage.input + (response.usage.cacheRead ?? 0),
        outputTokens: response.usage.output,
      });
      const text = response.content
        .filter((block) => block.type === "text")
        .map((block) => (block as { text: string }).text)
        .join("\n");
      const reply = text || "抱歉，我没有理解这个问题，请换个说法。";
      await record({ role: "assistant", content: reply, at: Date.now() });
      return { success: true, response: reply, conversation_id: conversationId };
    } catch (error) {
      logger.error(`[chat] 失败: ${(error as Error).message}`);
      return { success: false, response: `对话失败：${(error as Error).message}`, conversation_id: conversationId };
    }
  };
}
