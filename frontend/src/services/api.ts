import axios from 'axios'
import type {
  ChatMessage,
  ConversationItem,
  MemoryItem,
  PublicSettings,
  RuntimeSettings,
  TaskEvent,
  TaskSnapshot,
  TripFormData,
  TripHistoryItem,
  TripPlan,
  WsFrame,
} from '@/types'

/**
 * API 客户端：后端地址可在运行时配置（localStorage），
 * 默认同源，开发时由 Vite 代理到本地 server。
 */

const ENV_API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? ''
const ENV_AMAP_WEB_JS_KEY = import.meta.env.VITE_AMAP_WEB_JS_KEY ?? ''
const RUNTIME_API_BASE_STORAGE_KEY = 'easytrip.runtime.api_base_url'
const RUNTIME_AMAP_WEB_JS_KEY_STORAGE_KEY = 'easytrip.runtime.amap_web_js_key'
const USER_ID_STORAGE_KEY = 'easytrip.user_id'

const normalizeBaseUrl = (value: string | null | undefined): string =>
  String(value ?? '').trim().replace(/\/+$/, '')

const normalizeText = (value: unknown): string => String(value ?? '').trim()

const resolveDefaultApiBaseUrl = (): string => {
  const fromEnv = normalizeBaseUrl(ENV_API_BASE_URL)
  if (fromEnv) return fromEnv
  if (typeof window !== 'undefined' && window.location) {
    return normalizeBaseUrl(window.location.origin) || ''
  }
  return 'http://localhost:7860'
}

const DEFAULT_API_BASE_URL = resolveDefaultApiBaseUrl()

export const getRuntimeApiBaseUrl = (): string => {
  if (typeof window === 'undefined') return DEFAULT_API_BASE_URL
  return normalizeBaseUrl(window.localStorage.getItem(RUNTIME_API_BASE_STORAGE_KEY)) || DEFAULT_API_BASE_URL
}

export const setRuntimeApiBaseUrl = (value: string): string => {
  const normalized = normalizeBaseUrl(value) || DEFAULT_API_BASE_URL
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(RUNTIME_API_BASE_STORAGE_KEY, normalized)
  }
  return normalized
}

export const getRuntimeMapJsKey = (): string => {
  if (typeof window === 'undefined') return ENV_AMAP_WEB_JS_KEY
  return normalizeText(window.localStorage.getItem(RUNTIME_AMAP_WEB_JS_KEY_STORAGE_KEY)) || ENV_AMAP_WEB_JS_KEY
}

export const setRuntimeMapJsKey = (value: string): string => {
  const normalized = normalizeText(value)
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(RUNTIME_AMAP_WEB_JS_KEY_STORAGE_KEY, normalized)
  }
  return normalized
}

let sessionUser = ''
export const setSessionUser = (id: string) => { sessionUser = id }
export const getOrCreateUserId = (): string => {
  if (sessionUser) return sessionUser
  if (typeof window === 'undefined') return ''
  let uid = window.localStorage.getItem(USER_ID_STORAGE_KEY)
  if (!uid) {
    const cryptoObj = window.crypto as Crypto | undefined
    uid =
      cryptoObj && typeof cryptoObj.randomUUID === 'function'
        ? cryptoObj.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`
    window.localStorage.setItem(USER_ID_STORAGE_KEY, uid)
  }
  return uid
}

const apiClient = axios.create({
  withCredentials: true,
  timeout: 0,
  headers: { 'Content-Type': 'application/json' },
})

function usageChanged() {
  if (sessionUser) window.dispatchEvent(new Event('usage-changed'))
}
apiClient.interceptors.response.use(response => {
  if (response.config.method === 'post') usageChanged()
  return response
}, error => {
  if (error.response?.status === 401 && sessionUser) window.dispatchEvent(new Event('session-expired'))
  return Promise.reject(error)
})

apiClient.interceptors.request.use((config) => {
  config.baseURL = getRuntimeApiBaseUrl()
  return config
})

const errorMessage = (error: any, fallback: string): string =>
  error?.response?.data?.message || error?.message || fallback

// ===== 设置 =====
export async function getBackendSettings(): Promise<PublicSettings> {
  try {
    const response = await apiClient.get('/api/settings')
    return response.data?.data as PublicSettings
  } catch (error: any) {
    throw new Error(errorMessage(error, '读取配置失败'))
  }
}

export async function updateBackendSettings(updates: Partial<PublicSettings>): Promise<PublicSettings> {
  try {
    const response = await apiClient.put('/api/settings', updates)
    return response.data?.data as PublicSettings
  } catch (error: any) {
    throw new Error(errorMessage(error, '保存配置失败'))
  }
}

export async function getRuntimeSettings(): Promise<RuntimeSettings> {
  const backend = await getBackendSettings()
  const mapJsKey = getRuntimeMapJsKey() || backend.vite_amap_web_js_key
  return { api_base_url: getRuntimeApiBaseUrl(), ...backend, vite_amap_web_js_key: mapJsKey }
}

export async function saveRuntimeSettings(settings: RuntimeSettings): Promise<RuntimeSettings> {
  const previous = getRuntimeApiBaseUrl()
  const target = normalizeBaseUrl(settings.api_base_url) || previous
  setRuntimeApiBaseUrl(target)
  try {
    const backend = await updateBackendSettings({
      vite_amap_web_key: settings.vite_amap_web_key,
      vite_amap_web_js_key: settings.vite_amap_web_js_key,
      openai_api_key: settings.openai_api_key,
      openai_base_url: settings.openai_base_url,
      openai_model: settings.openai_model,
      planner_model_id: settings.planner_model_id,
      collector_model_id: settings.collector_model_id,
    })
    const mapJsKey = setRuntimeMapJsKey(settings.vite_amap_web_js_key || backend.vite_amap_web_js_key)
    return { api_base_url: target, ...backend, vite_amap_web_js_key: mapJsKey || backend.vite_amap_web_js_key }
  } catch (error) {
    setRuntimeApiBaseUrl(previous)
    throw error
  }
}

// ===== 旅行计划 =====
export interface SubmitResponse {
  success: boolean
  message: string
  task_id: string
}

export async function submitTripPlan(formData: TripFormData): Promise<SubmitResponse> {
  try {
    const payload = { ...formData, user_id: getOrCreateUserId() }
    const response = await apiClient.post('/api/trip/plan', payload)
    return response.data
  } catch (error: any) {
    throw new Error(errorMessage(error, '提交旅行计划失败'))
  }
}

export async function getTaskSnapshot(taskId: string): Promise<TaskSnapshot> {
  try {
    const response = await apiClient.get(`/api/trip/status/${taskId}`)
    return response.data?.data as TaskSnapshot
  } catch (error: any) {
    throw new Error(errorMessage(error, '查询任务状态失败'))
  }
}

export async function retryTripDay(taskId: string, day_index: number, version: number) {
  try {
    const response = await apiClient.post<{ success: boolean; data: TripPlan; message: string }>(
      `/api/trip/retry-day/${taskId}`, { user_id: getOrCreateUserId(), day_index, version },
    )
    return response.data
  } catch (err: any) {
    throw new Error(err.response?.data?.message || '重试失败，请从最近计划重新打开')
  }
}

export async function cancelTask(taskId: string): Promise<void> {
  await apiClient.post(`/api/trip/cancel/${taskId}`)
}

export async function getTripHistory(): Promise<TripHistoryItem[]> {
  try {
    const response = await apiClient.get('/api/trip/history')
    return Array.isArray(response.data?.data) ? (response.data.data as TripHistoryItem[]) : []
  } catch {
    return []
  }
}

export async function getHistoryPlan(planId: string): Promise<TripPlan | null> {
  try {
    const response = await apiClient.get(`/api/trip/history/${planId}`)
    return (response.data?.data as TripPlan) ?? null
  } catch {
    return null
  }
}

export interface PlanStreamHandlers {
  onSnapshot?: (snapshot: TaskSnapshot) => void
  onEvent?: (event: TaskEvent) => void
  onActivity?: (event: TaskEvent) => void
  onDone?: (plan: TripPlan, planId: string) => void
  onError?: (message: string) => void
}

const wsBaseUrl = (): string => getRuntimeApiBaseUrl().replace(/^http/i, 'ws').replace(/\/+$/, '')

/**
 * 订阅任务：服务端先发快照，再发增量事件。
 * 返回一个关闭函数。
 */
export function streamTask(taskId: string, handlers: PlanStreamHandlers): () => void {
  const socket = new WebSocket(`${wsBaseUrl()}/api/trip/ws/${taskId}`)
  let closedByCaller = false

  socket.onmessage = (ev) => {
    try {
      const frame = JSON.parse(ev.data) as WsFrame
      if (frame.type !== 'error' && ['completed', 'partial', 'failed', 'cancelled'].includes(frame.data.status)) usageChanged()
      if (frame.type === 'snapshot') {
        handlers.onSnapshot?.(frame.data)
        if ((frame.data.status === 'completed' || frame.data.status === 'partial') && frame.data.result) {
          handlers.onDone?.(frame.data.result.data, frame.data.result.plan_id)
        } else if (frame.data.status === 'failed') {
          handlers.onError?.(frame.data.error || frame.data.message)
        }
        return
      }
      if (frame.type === 'event') {
        const event = frame.data
        handlers.onEvent?.(event)
        if (event.activity) handlers.onActivity?.(event)
        if ((event.status === 'completed' || event.status === 'partial') && event.result) {
          handlers.onDone?.(event.result.data, event.result.plan_id)
        } else if (event.status === 'failed' || event.status === 'cancelled') {
          handlers.onError?.(event.error || event.message)
        }
        return
      }
      if (frame.type === 'error') handlers.onError?.(frame.data.message)
    } catch {
      handlers.onError?.('无法解析服务端消息')
    }
  }

  socket.onerror = () => {
    if (!closedByCaller) handlers.onError?.('WebSocket 连接失败')
  }

  return () => {
    closedByCaller = true
    socket.close()
  }
}

/**
 * 一键生成：提交任务并订阅事件流。
 */
export async function generateTripPlan(
  formData: TripFormData,
  handlers: PlanStreamHandlers,
): Promise<{ taskId: string; close: () => void }> {
  const submitted = await submitTripPlan(formData)
  const close = streamTask(submitted.task_id, handlers)
  return { taskId: submitted.task_id, close }
}

/** 页面刷新后重新挂接已提交的任务。 */
export async function resumeTripPlan(taskId: string, handlers: PlanStreamHandlers): Promise<() => void> {
  const snapshot = await getTaskSnapshot(taskId)
  if ((snapshot.status === 'completed' || snapshot.status === 'partial') && snapshot.result) {
    handlers.onDone?.(snapshot.result.data, snapshot.result.plan_id)
    return () => {}
  }
  if (snapshot.status === 'failed') {
    handlers.onError?.(snapshot.error || snapshot.message)
    return () => {}
  }
  return streamTask(taskId, handlers)
}

// ===== 对话 =====
export interface ChatResponse {
  success: boolean
  response: string
  conversation_id?: string
  /** mode="patch" 且修改成功时返回新计划。 */
  plan?: TripPlan
}

export async function sendChat(payload: {
  plan_id?: string
  message: string
  plan?: TripPlan | null
  history?: { role: string; content: string }[]
  language?: string
  conversation_id?: string
  mode?: 'chat' | 'patch'
}): Promise<ChatResponse> {
  try {
    const response = await apiClient.post('/api/chat', { ...payload, user_id: getOrCreateUserId() })
    return response.data
  } catch (error: any) {
    return { success: false, response: errorMessage(error, '对话失败') }
  }
}

export async function listConversations(): Promise<ConversationItem[]> {
  try {
    const response = await apiClient.get('/api/chat/conversations', { params: { user_id: getOrCreateUserId() } })
    return Array.isArray(response.data?.data) ? (response.data.data as ConversationItem[]) : []
  } catch {
    return []
  }
}

export async function listConversationMessages(conversationId: string): Promise<ChatMessage[]> {
  try {
    const response = await apiClient.get(`/api/chat/conversations/${conversationId}/messages`, {
      params: { user_id: getOrCreateUserId() },
    })
    return Array.isArray(response.data?.data) ? (response.data.data as ChatMessage[]) : []
  } catch {
    return []
  }
}

export async function deleteConversation(conversationId: string): Promise<boolean> {
  try {
    const response = await apiClient.delete(`/api/chat/conversations/${conversationId}`, {
      params: { user_id: getOrCreateUserId() },
    })
    return Boolean(response.data?.success)
  } catch {
    return false
  }
}

// ===== 记忆 =====
export async function listUserMemory(userId: string): Promise<MemoryItem[]> {
  try {
    const response = await apiClient.get('/api/memory', { params: { user_id: userId } })
    return response.data?.data ?? []
  } catch {
    return []
  }
}

export async function deleteMemoryItem(userId: string, memoryId: string): Promise<boolean> {
  try {
    const response = await apiClient.delete(`/api/memory/${memoryId}`, { params: { user_id: userId } })
    return Boolean(response.data?.success)
  } catch {
    return false
  }
}

export async function clearUserMemory(userId: string): Promise<void> {
  await apiClient.delete('/api/memory', { params: { user_id: userId } })
}

export default apiClient
