import { z } from "zod";

/**
 * 行程计划契约：既用于 HTTP 响应，也用于 `submit_trip_plan` 工具参数校验。
 */

export const LocationSchema = z.object({
  longitude: z.number(),
  latitude: z.number(),
});

export const AttractionSchema = z.object({
  poi_id: z.string().optional(),
  name: z.string().min(1),
  name_zh: z.string().optional().default(""),
  address: z.string().optional().default(""),
  location: LocationSchema.optional(),
  visit_duration: z.number().min(0).optional().default(120),
  description: z.string().optional().default(""),
  category: z.string().optional().default(""),
  ticket_price: z.number().min(0).optional().default(0),
  reservation_required: z.boolean().optional().default(false),
  reservation_tips: z.string().optional().default(""),
  image_url: z.string().optional().default(""),
});

export const HotelSchema = z.object({
  name: z.string().min(1),
  address: z.string().optional().default(""),
  location: LocationSchema.optional(),
  price_range: z.string().optional().default(""),
  rating: z.string().optional().default(""),
  type: z.string().optional().default(""),
  estimated_cost: z.number().min(0).optional().default(0),
});

export const MealSchema = z.object({
  type: z.enum(["breakfast", "lunch", "dinner", "snack"]).catch("lunch"),
  name: z.string().min(1),
  description: z.string().optional().default(""),
  estimated_cost: z.number().min(0).optional().default(0),
});

export const DayPlanSchema = z.object({
  verification: z.object({
    source: z.literal("amap"),
    pois: z.array(z.object({
      status: z.enum(["verified", "unknown", "conflict"]),
      id: z.string().optional(), name: z.string().optional(), city: z.string().optional(),
      reason: z.string().optional(),
    })),
    routes: z.array(z.object({
      mode: z.enum(["walking", "driving", "transit"]),
      minutes: z.number().nullable(), reason: z.string().optional(),
    })),
    known_minutes: z.number(), limit_minutes: z.number(),
  }).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  day_index: z.number().int().min(0),
  city: z.string().min(1),
  is_transfer_day: z.boolean().optional().default(false),
  transfer_info: z.string().optional().default(""),
  description: z.string().optional().default(""),
  transportation: z.string().optional().default(""),
  accommodation: z.string().optional().default(""),
  hotel: HotelSchema.nullable().optional(),
  attractions: z.array(AttractionSchema).default([]),
  meals: z.array(MealSchema).default([]),
});

export const WeatherInfoSchema = z.object({
  date: z.string(),
  city: z.string().optional().default(""),
  day_weather: z.string().optional().default(""),
  night_weather: z.string().optional().default(""),
  day_temp: z.number().optional().default(0),
  night_temp: z.number().optional().default(0),
  wind_direction: z.string().optional().default(""),
  wind_power: z.string().optional().default(""),
});

export const BudgetSchema = z.object({
  total_attractions: z.number().min(0).default(0),
  total_hotels: z.number().min(0).default(0),
  total_meals: z.number().min(0).default(0),
  total_transportation: z.number().min(0).default(0),
  total_inter_city_transport: z.number().min(0).default(0),
  total: z.number().min(0).default(0),
});

export const TripPlanSchema = z.object({
  budget_warnings: z.array(z.string()).optional(),
  city: z.string().min(1),
  cities: z.array(z.string()).default([]),
  start_date: z.string(),
  end_date: z.string(),
  days: z.array(DayPlanSchema).min(1),
  weather_info: z.array(WeatherInfoSchema).default([]),
  overall_suggestions: z.string().optional().default(""),
  budget: BudgetSchema.optional(),
});

export type TripPlan = z.infer<typeof TripPlanSchema>;
export type DayPlan = z.infer<typeof DayPlanSchema>;
export type Attraction = z.infer<typeof AttractionSchema>;
export type Budget = z.infer<typeof BudgetSchema>;

/**
 * 局部修改计划的补丁契约。
 *
 * 对话里用户说「把第二天换成一个博物馆」，agent 不需要整份重写计划，
 * 而是提交一个最小的结构化补丁；由 domain 的 applyPlanPatch 应用并校验。
 */
export const PlanPatchSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("replace_day"), day_index: z.number().int().min(0), day: DayPlanSchema }),
  z.object({ op: z.literal("update_hotel"), day_index: z.number().int().min(0), hotel: HotelSchema.nullable() }),
  z.object({ op: z.literal("add_attraction"), day_index: z.number().int().min(0), attraction: AttractionSchema }),
  z.object({ op: z.literal("remove_attraction"), day_index: z.number().int().min(0), attraction_name: z.string().min(1) }),
  z.object({ op: z.literal("update_meals"), day_index: z.number().int().min(0), meals: z.array(MealSchema) }),
  z.object({
    op: z.literal("update_day_meta"),
    day_index: z.number().int().min(0),
    description: z.string().optional(),
    transportation: z.string().optional(),
    accommodation: z.string().optional(),
  }),
]);
export type PlanPatch = z.infer<typeof PlanPatchSchema>;
