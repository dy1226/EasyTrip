import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import PlannerLive from '@/components/PlannerLive.vue'
import Itinerary from '@/components/Itinerary.vue'
import { usePlanner } from '@/composables/usePlanner'
import type { TripPlan } from '@/types'

const plan: TripPlan = {
  city: '杭州',
  cities: ['杭州'],
  start_date: '2026-03-01',
  end_date: '2026-03-01',
  overall_suggestions: '早上避开人流',
  weather_info: [],
  budget: {
    total_attractions: 60,
    total_hotels: 300,
    total_meals: 150,
    total_transportation: 40,
    total_inter_city_transport: 0,
    total: 550,
  },
  days: [
    {
      date: '2026-03-01',
      day_index: 0,
      city: '杭州',
      description: '西湖一日',
      attractions: [{ name: '断桥残雪', address: '北山街', location: { longitude: 120.155, latitude: 30.259 }, visit_duration: 60 }],
      meals: [
        { type: 'breakfast', name: '片儿川' },
        { type: 'lunch', name: '楼外楼' },
        { type: 'dinner', name: '知味观' },
      ],
      hotel: { name: '湖畔民宿', price_range: '¥300-500' },
    },
  ],
}

describe('PlannerLive', () => {
  it('渲染实时工具活动并合并开始/结束事件', () => {
    const { reset, applyEvent } = usePlanner()
    reset()
    applyEvent({
      task_id: 't1', status: 'running', stage: 'collecting', progress: 40, message: '搜集景点', at: 1,
      activity: { id: 'a1', tool: 'attraction_agent', label: '搜集景点', phase: 'start', at: 1 },
    })
    applyEvent({
      task_id: 't1', status: 'running', stage: 'collecting', progress: 50, message: '景点完成', at: 2,
      activity: { id: 'a1', tool: 'attraction_agent', label: '搜集景点', phase: 'end', at: 2, duration_ms: 1200 },
    })

    const wrapper = mount(PlannerLive)
    const items = wrapper.findAll('.feed li')
    expect(items).toHaveLength(1)
    expect(items[0]!.text()).toContain('搜集景点')
    expect(items[0]!.text()).toContain('1.2s')
    expect(wrapper.text()).toContain('50%')
    reset()
  })
})

describe('Itinerary', () => {
  it('渲染逐日时间轴、景点、餐食与预算', () => {
    const wrapper = mount(Itinerary, { props: { plan } })
    expect(wrapper.text()).toContain('D1')
    expect(wrapper.text()).toContain('断桥残雪')
    expect(wrapper.text()).toContain('片儿川')
    expect(wrapper.text()).toContain('湖畔民宿')
    expect(wrapper.text()).toContain('¥550')
    expect(wrapper.text()).toContain('早上避开人流')
  })
})
