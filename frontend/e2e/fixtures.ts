import type { Page } from '@playwright/test'
import type { TripPlan } from '../src/types'

/**
 * E2E 公共夹具：一份合法的行程计划，以及一个把后端（HTTP + WebSocket）
 * 全部 mock 掉的 `mockBackend`，让流程测试不依赖高德/大模型 Key。
 */

export const plan: TripPlan = {
  city: '杭州',
  cities: ['杭州', '苏州'],
  start_date: '2026-03-01',
  end_date: '2026-03-02',
  overall_suggestions: '清晨去西湖，避开午后人流。',
  weather_info: [{ date: '2026-03-01', day_weather: '多云', day_temp: 18, night_temp: 11 }],
  budget: {
    total_attractions: 120,
    total_hotels: 600,
    total_meals: 260,
    total_transportation: 80,
    total_inter_city_transport: 150,
    total: 1210,
  },
  days: [
    {
      date: '2026-03-01',
      day_index: 0,
      city: '杭州',
      description: '西湖环线',
      verification: {
        source: 'amap', known_minutes: 120, limit_minutes: 480,
        pois: [{ status: 'verified', id: 'demo' }, { status: 'unknown', reason: '存在同名景点' }],
        routes: [{ mode: 'walking', minutes: null, reason: '路段端点待确认' }],
      },
      attractions: [
        {
          name: '断桥残雪',
          address: '北山街',
          category: '风景',
          visit_duration: 60,
          location: { longitude: 120.155, latitude: 30.259 },
        },
        { name: '待核实景点', visit_duration: 60 },
      ],
      meals: [
        { type: 'breakfast', name: '片儿川' },
        { type: 'lunch', name: '楼外楼' },
        { type: 'dinner', name: '知味观' },
      ],
      hotel: { name: '湖畔民宿', price_range: '¥300-500' },
    },
    {
      date: '2026-03-02',
      day_index: 1,
      city: '苏州',
      is_transfer_day: true,
      transfer_info: '杭州东 → 苏州，高铁约 1.5 小时',
      attractions: [{ name: '拙政园', address: '东北街 178 号', visit_duration: 90 }],
      meals: [
        { type: 'breakfast', name: '生煎' },
        { type: 'lunch', name: '奥灶面' },
        { type: 'dinner', name: '松鹤楼' },
      ],
    },
  ],
}

export const taskId = 'task-e2e'

const json = (data: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(data) })

interface BackendOptions {
  /** 任务最终状态：成功下发完成事件，失败下发 failed 事件。 */
  outcome?: 'completed' | 'partial' | 'failed'
  history?: unknown[]
  memory?: unknown[]
  chatReply?: string
}

/**
 * 拦截页面上的所有后端调用：
 * - HTTP：settings / history / memory / chat / 提交任务
 * - WebSocket：快照先行，再推增量事件（与真实服务端协议一致）
 */
export async function mockBackend(page: Page, options: BackendOptions = {}) {
  const { outcome = 'completed', history = [], memory = [], chatReply = '第三天晚上可以去河坊街吃夜宵。' } = options
  const submitted: unknown[] = []
  await page.route('**/api/auth/me', route => route.fulfill(json({ enabled: false })))

  await page.route(/\/api\/trip\/history(\/.*)?$/, (route) =>
    route.fulfill(json({ success: true, data: route.request().url().endsWith('/history') ? history : plan })),
  )
  await page.route(/\/api\/memory/, (route) => route.fulfill(json({ success: true, data: memory })))
  await page.route(/\/api\/chat$/, (route) => route.fulfill(json({ success: true, response: chatReply })))
  await page.route(/\/api\/settings$/, async (route) => {
    if (route.request().method() === 'PUT') {
      const updates = route.request().postDataJSON() as Record<string, unknown>
      return route.fulfill(
        json({
          success: true,
          data: {
            vite_amap_web_key: '••••1234',
            vite_amap_web_js_key: 'js-key',
            openai_api_key: '••••abcd',
            openai_base_url: 'https://api.example.com/v1',
            openai_model: 'gpt-test',
            planner_model_id: '',
            collector_model_id: '',
            ...updates,
          },
        }),
      )
    }
    return route.fulfill(
      json({
        success: true,
        data: {
          vite_amap_web_key: '••••1234',
          vite_amap_web_js_key: 'js-key',
          openai_api_key: '••••abcd',
          openai_base_url: 'https://api.example.com/v1',
          openai_model: 'gpt-test',
          planner_model_id: '',
          collector_model_id: '',
        },
      }),
    )
  })
  await page.route(/\/api\/trip\/plan$/, async (route) => {
    submitted.push(route.request().postDataJSON())
    return route.fulfill(json({ success: true, message: '任务已创建', task_id: taskId }))
  })

  await page.routeWebSocket(/\/api\/trip\/ws\//, (ws) => {
    const snapshot = {
      task_id: taskId,
      status: 'running',
      stage: 'collecting',
      progress: 30,
      message: '正在搜集杭州的景点',
      activities: [{ id: 'a1', tool: 'attraction_agent', label: '搜集景点', phase: 'end', at: 2, duration_ms: 1500 }],
      created_at: Date.now(),
      updated_at: Date.now(),
    }
    ws.send(JSON.stringify({ type: 'snapshot', data: snapshot }))
    if (outcome === 'partial') {
      const partial = structuredClone(plan)
      partial.recovery = { version: 1, failed: [{ day_index: 1, reason: '时间冲突' }] }
      partial.days[1]!.attractions = []
      ws.send(JSON.stringify({ type: 'event', data: {
        task_id: taskId, status: 'partial', stage: 'partial', progress: 100, message: '有一天需要重试',
        result: { plan_id: 'plan-e2e', data: partial }, at: Date.now(),
      } }))
    } else if (outcome === 'completed') {
      ws.send(
        JSON.stringify({
          type: 'event',
          data: {
            task_id: taskId,
            status: 'completed',
            stage: 'completed',
            progress: 100,
            message: '规划完成',
            result: { plan_id: 'plan-e2e', data: plan },
            at: Date.now(),
          },
        }),
      )
    } else {
      ws.send(
        JSON.stringify({
          type: 'event',
          data: {
            task_id: taskId,
            status: 'failed',
            stage: 'failed',
            progress: 60,
            message: '规划失败',
            error: '模型未能提交合法的行程计划',
            at: Date.now(),
          },
        }),
      )
    }
  })

  return { submitted }
}
