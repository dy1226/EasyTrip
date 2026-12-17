<template>
  <div class="itinerary">
    <div class="layout">
      <ol class="timeline">
        <li v-for="day in plan.days" :key="day.date" class="day card" :class="{ active: day.day_index === activeDay }" @click="activeDay = day.day_index">
          <header class="day-head">
            <span class="day-no mono">D{{ day.day_index + 1 }}</span>
            <div class="day-title">
              <h3>{{ day.date }}</h3>
              <p class="muted">
                {{ day.city }}
                <span v-if="day.is_transfer_day" class="chip accent transfer">转场</span>
              </p>
            </div>
            <weather v-if="weatherFor(day.date)" :w="weatherFor(day.date)!" />
          </header>

          <div v-if="failure(day.day_index)" class="retry-day">
            <p class="pending">{{ failure(day.day_index)?.reason }}</p>
            <button type="button" class="btn btn-sm" :disabled="retrying !== null && retrying !== undefined"
              @click.stop="emit('retry', day.day_index)">
              {{ retrying === day.day_index ? '正在重试…' : `重新规划第 ${day.day_index + 1} 天` }}
            </button>
          </div>
          <template v-else>
          <p v-if="day.transfer_info" class="transfer-info">{{ day.transfer_info }}</p>
          <p v-if="day.description" class="desc">{{ day.description }}</p>

          <p v-if="day.verification" class="muted small">
            游玩及景点间交通已知 {{ day.verification.known_minutes }} 分钟 / 上限 {{ day.verification.limit_minutes }} 分钟
            <span v-if="day.verification.routes.some(r => r.minutes === null)" class="pending"> · 交通时间未核全</span>
          </p>
          <div class="stops">
            <div v-for="(spot, i) in day.attractions" :key="spot.name + i" class="stop">
              <span class="pin" />
              <div>
                <p v-if="i && day.verification?.routes[i - 1]" class="muted small">
                  {{ routeText(day.verification.routes[i - 1]) }}
                </p>
                <strong>{{ spot.name }}</strong>
                <template v-if="day.verification">
                  <span v-if="day.verification.pois[i]?.status === 'verified'" class="chip accent"
                    :title="day.verification.pois[i]?.id">高德已核实</span>
                  <p v-else class="pending small">待确认 · {{ day.verification.pois[i]?.reason }}</p>
                </template>
                <span v-if="spot.category" class="chip">{{ spot.category }}</span>
                <p class="muted small">{{ spot.address || '地址未提供' }}<span v-if="spot.visit_duration"> · 约 {{ spot.visit_duration }} 分钟</span></p>
                <p v-if="spot.description" class="small">{{ spot.description }}</p>
              </div>
            </div>
          </div>

          <div class="day-foot">
            <div class="meals">
              <span v-for="meal in day.meals" :key="meal.type + meal.name" class="meal">
                <em>{{ mealLabel(meal.type) }}</em>{{ meal.name }}
              </span>
            </div>
            <div v-if="day.hotel" class="hotel">🏨 {{ day.hotel.name }}<span v-if="day.hotel.price_range" class="muted"> · {{ day.hotel.price_range }}</span></div>
          </div>
          </template>
        </li>
      </ol>

      <aside class="side">
        <div class="card">
          <h3 class="side-title">总览</h3>
          <p class="muted small">{{ plan.start_date }} → {{ plan.end_date }} · {{ plan.days.length }} 天</p>
          <div class="cities">
            <span v-for="city in plan.cities" :key="city" class="chip sea">{{ city }}</span>
          </div>
          <p v-if="plan.recovery" class="pending small">部分日期待修复，预算仅含已确认的日程及预留交通费。</p>
          <div v-if="plan.budget" class="budget">
            <h4>预算估算</h4>
            <div class="budget-row"><span>景点门票</span><span class="mono">¥{{ plan.budget.total_attractions }}</span></div>
            <div class="budget-row"><span>住宿</span><span class="mono">¥{{ plan.budget.total_hotels }}</span></div>
            <div class="budget-row"><span>餐饮</span><span class="mono">¥{{ plan.budget.total_meals }}</span></div>
            <div class="budget-row"><span>市内交通</span><span class="mono">¥{{ plan.budget.total_transportation }}</span></div>
            <div v-if="plan.budget.total_inter_city_transport" class="budget-row"><span>城际交通</span><span class="mono">¥{{ plan.budget.total_inter_city_transport }}</span></div>
            <div class="budget-row total"><span>合计</span><span class="mono">¥{{ plan.budget.total }}</span></div>
          </div>
          <p v-if="plan.days[0]?.verification" class="muted small">按景点门票、餐饮、住宿（末日除外）和预估交通费汇总。路线耗时仅为查询时估算，未包含用餐及跨城时间。</p>
          <p v-for="warning in plan.budget_warnings" :key="warning" class="small pending">{{ warning }}</p>
          <p v-if="plan.overall_suggestions" class="suggestions">{{ plan.overall_suggestions }}</p>
        </div>

        <div class="card map-card">
          <h3 class="side-title">地图</h3>
          <div v-if="mapKey" ref="mapEl" class="map" />
          <p v-else class="muted small">配置高德 JS Key 后显示地图。当前可点击左侧日程查看景点坐标。</p>
          <ul v-if="activeSpots.length" class="coords">
            <li v-for="spot in activeSpots" :key="spot.name" class="mono">{{ spot.name }} · {{ spot.location?.longitude?.toFixed(3) }}, {{ spot.location?.latitude?.toFixed(3) }}</li>
          </ul>
        </div>
      </aside>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineComponent, h, nextTick, onMounted, ref, watch } from 'vue'
import type { TripPlan, WeatherInfo } from '@/types'
import { getRuntimeMapJsKey } from '@/services/api'

const props = defineProps<{ plan: TripPlan; retrying?: number | null }>()
const emit = defineEmits<{ (e: 'retry', index: number): void }>()
const failure = (index: number) => props.plan.recovery?.failed.find(f => f.day_index === index)

const Weather = defineComponent({
  props: { w: { type: Object as () => WeatherInfo, required: true } },
  setup(p) {
    return () =>
      h('span', { class: 'chip weather' }, [
        `${p.w.day_weather ?? ''} ${p.w.day_temp ?? '--'}° / ${p.w.night_temp ?? '--'}°`,
      ])
  },
})

const activeDay = ref(0)
const mapKey = getRuntimeMapJsKey()
const mapEl = ref<HTMLElement | null>(null)
let mapInstance: any = null
let markers: any[] = []

const weatherFor = (date: string) => props.plan.weather_info?.find((w) => w.date === date)
const routeText = (r: { mode: 'walking' | 'driving' | 'transit'; minutes: number | null; reason?: string }) => {
  const mode = { walking: '步行', driving: '驾车', transit: '公共交通' }[r.mode]
  return r.minutes === null ? `从上一景点出发 · ${mode}时间待确认（${r.reason}）` : `从上一景点出发 · ${mode}约 ${r.minutes} 分钟`
}
const mealLabel = (type: string) =>
  ({ breakfast: '早', lunch: '午', dinner: '晚', snack: '点' })[type] ?? type

const activeSpots = computed(
  () => props.plan.days[activeDay.value]?.attractions.filter((spot) => spot.location) ?? [],
)

async function renderMap() {
  if (!mapKey || !mapEl.value) return
  const AMapLoader = (await import('@amap/amap-jsapi-loader')).default
  const AMap = await AMapLoader.load({ key: mapKey, version: '2.0' })
  if (!mapInstance) {
    mapInstance = new AMap.Map(mapEl.value, { zoom: 11, viewMode: '2D' })
  }
  markers.forEach((m) => m.setMap(null))
  markers = activeSpots.value.map((spot) => {
    const marker = new AMap.Marker({
      position: [spot.location!.longitude, spot.location!.latitude],
      title: spot.name,
    })
    marker.setMap(mapInstance)
    return marker
  })
  if (markers.length) mapInstance.setFitView(markers)
}

watch(activeDay, () => nextTick(renderMap))
onMounted(renderMap)
</script>

<style scoped>
.layout { display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 20px; align-items: start; }
.timeline { list-style: none; margin: 0; padding: 0 0 0 18px; position: relative; display: flex; flex-direction: column; gap: 14px; }
.timeline::before { content: ''; position: absolute; left: 5px; top: 8px; bottom: 8px; width: 1.5px; background: var(--line); }
.day { position: relative; padding: 16px 18px; cursor: pointer; transition: border-color 0.15s ease; }
.day::before { content: ''; position: absolute; left: -18px; top: 22px; width: 9px; height: 9px; border-radius: 50%; background: var(--paper); border: 2px solid var(--ink-faint); }
.day.active { border-color: var(--ink); box-shadow: 0 0 0 2px rgba(31, 42, 58, 0.08); }
.day.active::before { background: var(--accent); border-color: var(--accent); }
.day-head { display: flex; align-items: center; gap: 12px; }
.day-no { font-size: 12px; color: var(--accent); font-weight: 600; }
.day-title { flex: 1; }
.day-title h3 { font-size: 16px; }
.day-title p { margin: 0; font-size: 13px; display: flex; align-items: center; gap: 8px; }
.transfer { font-size: 11px; padding: 1px 8px; }
.desc { font-size: 13.5px; color: var(--ink-soft); margin: 8px 0 0; }
.transfer-info { font-size: 13px; color: var(--sea); margin: 6px 0 0; }
.stops { margin-top: 10px; display: flex; flex-direction: column; gap: 8px; }
.stop { display: flex; gap: 10px; font-size: 14px; }
.stop strong { margin-right: 6px; }
.pin { width: 8px; height: 8px; border-radius: 50%; background: var(--sea); margin-top: 8px; flex: none; }
.small { font-size: 12.5px; margin: 2px 0 0; }
.day-foot { display: flex; flex-wrap: wrap; gap: 10px 22px; margin-top: 12px; padding-top: 10px; border-top: 1px dashed var(--line); font-size: 13px; }
.meals { display: flex; flex-wrap: wrap; gap: 12px; }
.meal em { font-style: normal; color: var(--ink-faint); margin-right: 4px; }
.hotel { color: var(--ink-soft); }
.side { display: flex; flex-direction: column; gap: 14px; position: sticky; top: 88px; }
.side-title { font-size: 15px; margin-bottom: 8px; }
.cities { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.retry-day { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.pending { color: #986015; }
.budget { margin-top: 14px; }
.budget h4 { margin: 0 0 6px; font-size: 13px; letter-spacing: 0.05em; text-transform: uppercase; color: var(--ink-faint); }
.budget-row { display: flex; justify-content: space-between; font-size: 13px; padding: 3px 0; }
.budget-row.total { border-top: 1px solid var(--line); margin-top: 4px; padding-top: 8px; font-weight: 600; }
.suggestions { margin: 14px 0 0; font-size: 13px; color: var(--ink-soft); }
.map { height: 220px; border-radius: 10px; overflow: hidden; border: 1px solid var(--line); }
.coords { list-style: none; margin: 8px 0 0; padding: 0; font-size: 11.5px; color: var(--ink-faint); }
@media (max-width: 960px) {
  .layout { grid-template-columns: 1fr; }
  .side { position: static; }
}
</style>
