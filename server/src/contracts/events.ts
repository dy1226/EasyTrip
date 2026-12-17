import { z } from "zod";

/**
 * 任务与 WebSocket 事件契约（前后端共享）。
 *
 * 任务状态机：
 *   queued -> running -> completed | partial | failed | cancelled
 *   running 内部用 stage 表达子阶段（collecting / planning / validating）。
 */

export const TaskStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "partial",
  "failed",
  "cancelled",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskStageSchema = z.enum([
  "submitted",
  "initializing",
  "collecting",
  "planning",
  "validating",
  "completed",
  "partial",
  "failed",
  "cancelled",
]);
export type TaskStage = z.infer<typeof TaskStageSchema>;

/** 一次工具调用的活动记录，用于前端实时活动流。 */
export const ActivitySchema = z.object({
  id: z.string(),
  tool: z.string(),
  label: z.string().default(""),
  phase: z.enum(["start", "end"]),
  at: z.number(),
  duration_ms: z.number().optional(),
  is_error: z.boolean().optional(),
  summary: z.string().optional(),
});
export type Activity = z.infer<typeof ActivitySchema>;

/** 单任务累计的 token 用量（成本核算）。 */
export const UsageSchema = z.object({
  inputTokens: z.number().default(0),
  outputTokens: z.number().default(0),
});
export type Usage = z.infer<typeof UsageSchema>;

/** 推送给前端的任务事件（快照与增量使用同一结构）。 */
export const TaskEventSchema = z.object({
  task_id: z.string(),
  status: TaskStatusSchema,
  stage: TaskStageSchema,
  progress: z.number().min(0).max(100),
  message: z.string(),
  activity: ActivitySchema.optional(),
  error: z.string().optional(),
  /** 累计 token 用量（latest wins，重放时覆盖而不是累加）。 */
  usage: UsageSchema.optional(),
  /** 仅在 completed / partial 事件或快照中出现。 */
  result: z.any().optional(),
  /** 仅失败事件携带，供前端回填表单重试。 */
  request_payload: z.any().optional(),
  at: z.number(),
});
export type TaskEvent = z.infer<typeof TaskEventSchema>;

/** 任务快照（GET /api/trip/status/:id）。 */
export const TaskSnapshotSchema = z.object({
  task_id: z.string(),
  status: TaskStatusSchema,
  stage: TaskStageSchema,
  progress: z.number(),
  message: z.string(),
  activities: z.array(ActivitySchema).default([]),
  usage: UsageSchema.optional(),
  result: z.any().optional(),
  error: z.string().optional(),
  request_payload: z.any().optional(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type TaskSnapshot = z.infer<typeof TaskSnapshotSchema>;

/** 历史计划摘要（GET /api/trip/history）。 */
export const HistoryItemSchema = z.object({
  partial: z.boolean().optional(),
  plan_id: z.string(),
  task_id: z.string(),
  city: z.string(),
  cities: z.array(z.string()).default([]),
  start_date: z.string(),
  end_date: z.string(),
  travel_days: z.number(),
  updated_at: z.string(),
  overall_suggestions: z.string().default(""),
});
export type HistoryItem = z.infer<typeof HistoryItemSchema>;

/** 计划成功生成后的响应体。 */
export const TripPlanResponseSchema = z.object({
  success: z.boolean(),
  message: z.string(),
  plan_id: z.string(),
  data: z.any(),
});
export type TripPlanResponse = z.infer<typeof TripPlanResponseSchema>;
