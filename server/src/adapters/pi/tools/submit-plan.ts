/**
 * 工具定义：用 pi 的 defineTool + JSON Schema 描述参数。
 *
 * 与旧版的根本区别：模型不必"输出一段文本再由正则抠 JSON"，
 * 工具参数由框架按 schema 校验，非法参数会作为错误结果回传给模型重试。
 */

import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { currentTracer } from "../../observability/context.ts";
import type { VerifyPlan } from "../../../application/verify-plan.ts";
import { checkPlan, type PlanIssue } from "../../../domain/itinerary.ts";
import { TripPlanSchema, type TripPlan, type TripRequest } from "../../../contracts/index.ts";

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
          poi_id: Type.Optional(Type.String({ description: "高德工具返回的景点 ID，未知则省略" })),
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
  acceptedId?: string;
  draft?: TripPlan;
  repairDay?: number;
  busy?: boolean;
  records?: Map<string, { plan: unknown; issues: PlanIssue[] }>;
}

export function createSubmitPlanTool(
  controller: SubmitPlanController,
  request?: TripRequest,
  verify?: VerifyPlan,
): ToolDefinition<typeof TripPlanParameters, unknown> {
  return defineTool<typeof TripPlanParameters, unknown>({
    name: "submit_trip_plan",
    label: "提交旅行计划",
    description: "首次提交完整计划。若反馈指定局部修复，保留顶层字段，days 只提交该日及原 day_index。最多修复两次。",
    parameters: TripPlanParameters,
    execute: async (id, params) => {
      const reject = (issues: PlanIssue[], hint: string) => {
        const label = issues[0]?.code === "SCHEMA" ? "计划字段" :
          issues.some(i => i.code === "CITY") ? "城市分配" : "计划内容";
        const reason = issues.slice(0, 12).map(i => `[${i.code}] ${i.message}`).join("；");
        return {
          content: [{ type: "text" as const, text: `${label}不合法：${reason}。${hint}` }],
          details: { issues }, isError: true, terminate: controller.attempts >= 3,
        };
      };
      if (controller.busy || controller.submitted || controller.attempts >= 3)
        return reject([{ code: "ATTEMPT_LIMIT", message: "不可重复提交" }], "");
      controller.attempts++;
      controller.busy = true;
      try {
        const index = controller.repairDay;
        let candidate: unknown = params;
        if (controller.draft && index !== undefined) {
          const day = params.days?.find(d => d.day_index === index);
          if (day) {
            const merged = structuredClone(controller.draft);
            candidate = { ...merged, days: merged.days.map((d, i) => i === index ? day : d) };
          } else candidate = null;
        }
        const tracer=currentTracer();
        const validation=tracer?.startSpan("plan.verify",undefined,{
          attempt:controller.attempts,repair:index===undefined?"full":"day",
        });
        const validate=async()=>{
          const result=checkPlan(candidate,request);
          if (result.plan && verify) result.issues.push(...await verify(result.plan));
          validation?.setAttribute("issues",result.issues.length);
          validation?.setAttribute("is_error",result.issues.length>0);
          return result;
        };
        const { plan, issues } = tracer && validation ? await tracer.withSpan(validation,validate) : await validate();
        const day = issues[0]?.day_index;
        if (day !== undefined && issues.every(i => i.day_index === day)) {
          // 结构有效的单日业务错误也能局部修复，例如第二天分配错城市。
          const draft = plan ?? TripPlanSchema.safeParse(candidate).data;
          if (draft) {
            controller.repairDay = day;
            controller.draft = draft;
          }
        } else if (!issues.some(i => i.code === "SCHEMA")) {
          controller.repairDay = undefined;
          controller.draft = undefined;
        }
        controller.records?.set(id, { plan: plan ?? candidate, issues });
        if (!plan || issues.length) {
          const hint = controller.repairDay !== undefined
            ? `局部修复：days 只提交 day_index=${controller.repairDay} 的完整一天，其他日期已保留。`
            : "请修正后重新提交完整计划。";
          return reject(issues, controller.attempts >= 3 ? "修复次数已用完。" : hint);
        }
        controller.submitted = plan;
        controller.acceptedId = id;
        return {
          content: [{ type: "text" as const, text: "计划已接收。" }],
          details: plan, terminate: true,
        };
      } finally {
        controller.busy = false;
      }
    },
  });
}
