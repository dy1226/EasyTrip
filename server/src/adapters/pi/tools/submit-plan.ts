/**
 * 工具定义：用 pi 的 defineTool + JSON Schema 描述参数。
 *
 * 与旧版的根本区别：模型不必"输出一段文本再由正则抠 JSON"，
 * 工具参数由框架按 schema 校验，非法参数会作为错误结果回传给模型重试。
 */

import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { TripPlanSchema } from "../../../contracts/index.ts";
import { validateCityAllocation, validateItinerary } from "../../../domain/itinerary.ts";
import type { TripPlan, TripRequest } from "../../../contracts/index.ts";

/**
 * 把 zod schema 转成 TypeBox/JSON Schema 太绕，这里手写一份与 contracts/plan.ts 对齐的
 * TypeBox schema（contracts 的 zod 版本仍是最终校验，两道关卡）。
 */
export const TripPlanParameters = Type.Object({
  city: Type.String({ description: "首个城市（兼容字段）" }),
  cities: Type.Array(Type.String(), { description: "途经城市列表" }),
  start_date: Type.String({ description: "YYYY-MM-DD" }),
  end_date: Type.String({ description: "YYYY-MM-DD" }),
  days: Type.Array(
    Type.Object({
      date: Type.String({ description: "YYYY-MM-DD" }),
      day_index: Type.Number({ description: "从 0 开始的连续天数序号" }),
      city: Type.String(),
      is_transfer_day: Type.Optional(Type.Boolean()),
      transfer_info: Type.Optional(Type.String()),
      description: Type.Optional(Type.String()),
      transportation: Type.Optional(Type.String()),
      accommodation: Type.Optional(Type.String()),
      hotel: Type.Optional(
        Type.Object({
          name: Type.String(),
          address: Type.Optional(Type.String()),
          location: Type.Optional(
            Type.Object({ longitude: Type.Number(), latitude: Type.Number() }),
          ),
          price_range: Type.Optional(Type.String()),
          rating: Type.Optional(Type.String()),
          type: Type.Optional(Type.String()),
          estimated_cost: Type.Optional(Type.Number()),
        }),
      ),
      attractions: Type.Array(
        Type.Object({
          name: Type.String(),
          name_zh: Type.Optional(Type.String()),
          address: Type.Optional(Type.String()),
          location: Type.Optional(
            Type.Object({ longitude: Type.Number(), latitude: Type.Number() }),
          ),
          visit_duration: Type.Optional(Type.Number()),
          description: Type.Optional(Type.String()),
          category: Type.Optional(Type.String()),
          ticket_price: Type.Optional(Type.Number()),
          reservation_required: Type.Optional(Type.Boolean()),
          reservation_tips: Type.Optional(Type.String()),
        }),
      ),
      meals: Type.Array(
        Type.Object({
          type: Type.String({ description: "breakfast | lunch | dinner | snack" }),
          name: Type.String(),
          description: Type.Optional(Type.String()),
          estimated_cost: Type.Optional(Type.Number()),
        }),
      ),
    }),
  ),
  weather_info: Type.Optional(
    Type.Array(
      Type.Object({
        date: Type.String(),
        city: Type.Optional(Type.String()),
        day_weather: Type.Optional(Type.String()),
        night_weather: Type.Optional(Type.String()),
        day_temp: Type.Optional(Type.Number()),
        night_temp: Type.Optional(Type.Number()),
        wind_direction: Type.Optional(Type.String()),
        wind_power: Type.Optional(Type.String()),
      }),
    ),
  ),
  overall_suggestions: Type.Optional(Type.String()),
  budget: Type.Optional(
    Type.Object({
      total_attractions: Type.Number(),
      total_hotels: Type.Number(),
      total_meals: Type.Number(),
      total_transportation: Type.Number(),
      total_inter_city_transport: Type.Number(),
      total: Type.Number(),
    }),
  ),
});

export interface SubmitPlanController {
  /** 最近一次通过校验的计划。 */
  submitted: TripPlan | null;
  /** 提交次数（用于观测模型是否反复被拒）。 */
  attempts: number;
}

export function createSubmitPlanTool(
  controller: SubmitPlanController,
  request?: TripRequest,
): ToolDefinition<typeof TripPlanParameters, unknown> {
  return defineTool({
    name: "submit_trip_plan",
    label: "提交旅行计划",
    description:
      "提交最终的旅行计划。字段必须完整；预算为纯数字且分项之和等于合计。校验失败会返回错误列表，请修正后重新提交。",
    parameters: TripPlanParameters,
    execute: async (_toolCallId, params) => {
      controller.attempts += 1;
      const parsed = TripPlanSchema.safeParse(params);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .slice(0, 12)
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("；");
        return {
          content: [{ type: "text" as const, text: `计划字段不合法：${issues}。请修正后重新提交。` }],
          details: {},
          isError: true,
        };
      }
      const errors = validateItinerary(parsed.data);
      if (errors.length > 0) {
        return {
          content: [{ type: "text" as const, text: `计划内容不合法：${errors.join("；")}。请修正后重新提交。` }],
          details: {},
          isError: true,
        };
      }
      // 多城市：每天的 city 必须与按停留天数分配的序列一致。
      if (request) {
        const allocationErrors = validateCityAllocation(request, parsed.data);
        if (allocationErrors.length > 0) {
          return {
            content: [
              { type: "text" as const, text: `城市分配不合法：${allocationErrors.join("；")}。请修正后重新提交。` },
            ],
            details: {},
            isError: true,
          };
        }
      }
      controller.submitted = parsed.data;
      return {
        content: [{ type: "text" as const, text: "计划已接收。" }],
        details: parsed.data,
        terminate: true,
      };
    },
  });
}
