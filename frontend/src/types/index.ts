// 前后端共享契约的前端镜像：字段与 server/src/contracts 保持一致。

export interface CityStay {
  city: string
  days: number
}

export interface Location {
  longitude: number
  latitude: number
}

export interface Attraction {
  name: string
  name_zh?: string
  address?: string
  location?: Location
  visit_duration?: number
  description?: string
  category?: string
  ticket_price?: number
  reservation_required?: boolean
  reservation_tips?: string
  image_url?: string
}

export interface Meal {
  type: 'breakfast' | 'lunch' | 'dinner' | 'snack'
  name: string
  description?: string
  estimated_cost?: number
}

export interface Hotel {
  name: string
  address?: string
  location?: Location
  price_range?: string
  rating?: string
  type?: string
  estimated_cost?: number
}

export interface Budget {
  total_attractions: number
  total_hotels: number
  total_meals: number
  total_transportation: number
  total_inter_city_transport: number
  total: number
}

export interface DayPlan {
  verification?: {
    source: 'amap'
    pois: { status: 'verified' | 'unknown' | 'conflict'; id?: string; reason?: string }[]
    routes: { mode: 'walking' | 'driving' | 'transit'; minutes: number | null; reason?: string }[]
    known_minutes: number
    limit_minutes: number
  }
  date: string
  day_index: number
  city: string
  is_transfer_day?: boolean
  transfer_info?: string
  description?: string
  transportation?: string
  accommodation?: string
  hotel?: Hotel | null
  attractions: Attraction[]
  meals: Meal[]
}

export interface WeatherInfo {
  date: string
  city?: string
  day_weather?: string
  night_weather?: string
  day_temp?: number
  night_temp?: number
  wind_direction?: string
  wind_power?: string
}

export interface TripPlan {
  recovery?: { version: number; failed: { day_index: number; reason: string }[] }
  city: string
  cities: string[]
  start_date: string
  end_date: string
  days: DayPlan[]
  weather_info: WeatherInfo[]
  overall_suggestions?: string
  budget_warnings?: string[]
  budget?: Budget
}

export interface TripFormData {
  budget_limit?: number
  daily_minutes?: number
  city?: string
  cities: CityStay[]
  start_date: string
  end_date: string
  travel_days: number
  transportation: string
  accommodation: string
  preferences: string[]
  free_text_input: string
  language?: string
  user_id?: string
}

// ===== 任务与事件（与 server/src/contracts/events.ts 对齐）=====

export type TaskStatus = 'queued' | 'running' | 'partial' | 'completed' | 'failed' | 'cancelled'

export type TaskStage =
  | 'submitted'
  | 'initializing'
  | 'collecting'
  | 'planning'
  | 'validating'
  | 'partial' | 'completed'
  | 'failed'
  | 'cancelled'

export interface Activity {
  id: string
  tool: string
  label: string
  phase: 'start' | 'end'
  at: number
  duration_ms?: number
  is_error?: boolean
  summary?: string
}

export interface TaskEvent {
  task_id: string
  status: TaskStatus
  stage: TaskStage
  progress: number
  message: string
  activity?: Activity
  error?: string
  result?: { plan_id: string; data: TripPlan }
  request_payload?: unknown
  at: number
}

export interface TaskSnapshot {
  task_id: string
  status: TaskStatus
  stage: TaskStage
  progress: number
  message: string
  activities: Activity[]
  result?: { plan_id: string; data: TripPlan }
  error?: string
  request_payload?: unknown
  created_at: number
  updated_at: number
}

/** WebSocket 帧：快照先行，随后是增量事件。 */
export type WsFrame =
  | { type: 'snapshot'; data: TaskSnapshot }
  | { type: 'event'; data: TaskEvent }
  | { type: 'error'; data: { message: string } }

export interface TripHistoryItem {
  partial?: boolean
  plan_id: string
  task_id: string
  city: string
  cities: string[]
  start_date: string
  end_date: string
  travel_days: number
  updated_at: string
  overall_suggestions: string
}

export interface MemoryItem {
  memoryId: string
  content: string
  source: string
  weight: number
  createTime: number
  lastAccessTime: number
}

export interface PublicSettings {
  vite_amap_web_key: string
  vite_amap_web_js_key: string
  openai_api_key: string
  openai_base_url: string
  openai_model: string
  planner_model_id: string
  collector_model_id: string
}

export interface RuntimeSettings extends PublicSettings {
  api_base_url: string
}

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface ConversationItem {
  id: string
  userId: string
  planId?: string
  title: string
  updatedAt: number
}
