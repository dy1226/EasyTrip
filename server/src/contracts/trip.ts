import { z } from "zod";

/**
 * 请求契约：与前端 TripFormData 对齐（单城市/多城市均走 cities）。
 */

export const CityStaySchema = z.object({
  city: z.string().min(1).max(64),
  days: z.number().int().min(1).max(15),
});

export const TripRequestSchema = z.object({
  /** 单城市兼容字段，可省略（normalize 时由 cities 推导）。 */
  city: z.string().max(64).optional().default(""),
  cities: z.array(CityStaySchema).min(1).max(6),
  start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "start_date 必须为 YYYY-MM-DD"),
  end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "end_date 必须为 YYYY-MM-DD"),
  travel_days: z.number().int().min(1).max(30),
  budget_limit: z.number().positive().optional(),
  daily_minutes: z.number().int().min(60).max(1440).optional(),
  transportation: z.string().min(1).max(64),
  accommodation: z.string().min(1).max(64),
  preferences: z.array(z.string().max(64)).max(10).default([]),
  free_text_input: z.string().max(2000).optional().default(""),
  language: z.string().max(10).optional().default("zh"),
  user_id: z.string().max(128).optional().default(""),
});

export type TripRequest = z.infer<typeof TripRequestSchema>;
export type CityStay = z.infer<typeof CityStaySchema>;

/** 兼容旧前端的单城市请求：只填了 city 时自动转换为 cities。 */
export function normalizeTripRequest(raw: unknown): TripRequest {
  const input = (raw ?? {}) as Record<string, unknown>;
  const city = typeof input.city === "string" ? input.city : "";
  const hasCities = Array.isArray(input.cities) && input.cities.length > 0;
  if (!hasCities && city) {
    const travelDays = Number(input.travel_days) || 1;
    input.cities = [{ city, days: travelDays }];
  }
  const parsed = TripRequestSchema.parse(input);
  return { ...parsed, city: parsed.city || parsed.cities[0]!.city };
}
