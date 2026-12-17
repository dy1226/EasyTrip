<template>
  <div class="home">
    <header class="hero">
      <span class="chip accent">由 pi agent 驱动</span>
      <h1>把一座城市的几天，<br />排成一张可以走过的地图。</h1>
      <p class="muted lead">
        输入城市与天数，EasyTrip 的规划 agent 会并行搜集景点、天气与酒店，再逐日排成时间轴。
      </p>
    </header>

    <div class="grid">
      <form class="card form" @submit.prevent="submit">
        <div class="form-head">
          <h2>行程设置</h2>
          <span class="muted small">共 {{ totalDays }} 天</span>
        </div>

        <div class="stays">
          <div v-for="(stay, i) in form.cities" :key="i" class="stay">
            <input v-model="stay.city" class="input city" placeholder="城市，例如 杭州" />
            <div class="stepper">
              <button type="button" class="btn btn-sm" @click="stay.days = Math.max(1, stay.days - 1)">−</button>
              <span class="mono">{{ stay.days }} 天</span>
              <button type="button" class="btn btn-sm" @click="stay.days = Math.min(15, stay.days + 1)">+</button>
            </div>
            <button type="button" class="btn btn-ghost btn-sm" :disabled="form.cities.length === 1" @click="removeCity(i)">移除</button>
          </div>
          <button type="button" class="btn btn-sm add-city" @click="addCity">+ 添加城市</button>
        </div>

        <div class="row">
          <div class="field">
            <label>出发日期</label>
            <input v-model="form.start_date" type="date" class="input" required />
          </div>
          <div class="field">
            <label>交通方式</label>
            <select v-model="form.transportation" class="select">
              <option v-for="item in transportations" :key="item" :value="item">{{ item }}</option>
            </select>
          </div>
          <div class="field">
            <label>住宿偏好</label>
            <select v-model="form.accommodation" class="select">
              <option v-for="item in accommodations" :key="item" :value="item">{{ item }}</option>
            </select>
          </div>
        </div>

        <div class="limits">
          <label class="field">总预算上限（元）
            <input v-model.number="form.budget" class="input" type="number" min="1" placeholder="不限" />
          </label>
          <label class="field">每日游玩及交通（小时）
            <input v-model.number="form.hours" class="input" type="number" min="1" max="24" step="0.5" required />
          </label>
        </div>

        <div class="field">
          <label>旅行偏好</label>
          <div class="prefs">
            <button
              v-for="pref in preferenceOptions"
              :key="pref"
              type="button"
              class="chip pref"
              :class="{ on: form.preferences.includes(pref) }"
              @click="togglePreference(pref)"
            >
              {{ pref }}
            </button>
          </div>
        </div>

        <div class="field">
          <label>补充要求（可选）</label>
          <textarea v-model="form.free_text_input" class="textarea" placeholder="例如：想避开人多的网红点，多安排本地小吃和博物馆。" />
        </div>

        <div v-if="error" class="error">{{ error }}</div>

        <button class="btn btn-primary submit" type="submit" :disabled="!canSubmit">
          生成旅行计划 →
        </button>
      </form>

      <aside class="side">
        <PlannerLive v-if="state.status !== 'idle'" />
        <div v-if="state.status === 'failed'" class="card fail">
          <h3>这次没有生成成功</h3>
          <p class="muted small">{{ state.error }}</p>
          <button class="btn btn-sm" @click="reset">重新填写</button>
        </div>

        <div class="card history">
          <h3>最近计划</h3>
          <ul v-if="history.length">
            <li v-for="item in history" :key="item.plan_id" @click="openHistory(item.plan_id)">
              <strong><span v-if="item.partial" class="chip">待修复</span>{{ item.cities.join(' · ') || item.city }}</strong>
              <span class="muted small">{{ item.start_date }} → {{ item.end_date }} · {{ item.travel_days }} 天</span>
            </li>
          </ul>
          <p v-else class="muted small">还没有历史计划。</p>
        </div>

        <MemoryCenter />
      </aside>
    </div>

    <Transition name="fade">
      <section v-if="state.plan" class="result">
        <div class="result-head">
          <h2>你的行程</h2>
          <button class="btn btn-sm" @click="reset">重新规划</button>
        </div>
        <p v-if="retryError" class="error" role="alert">{{ retryError }}</p>
        <Itinerary :key="state.planId" :plan="state.plan" :retrying="retrying" @retry="retryDay" />
      </section>
    </Transition>

    <ChatDock v-if="state.plan && !state.plan.recovery" :plan-id="state.planId" :plan="state.plan" language="zh" @plan-updated="onPlanUpdated" />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import PlannerLive from '@/components/PlannerLive.vue'
import Itinerary from '@/components/Itinerary.vue'
import ChatDock from '@/components/ChatDock.vue'
import MemoryCenter from '@/components/MemoryCenter.vue'
import { usePlanner } from '@/composables/usePlanner'
import { generateTripPlan, getHistoryPlan, getTripHistory, retryTripDay } from '@/services/api'
import type { CityStay, TripHistoryItem } from '@/types'

const { state, reset, applyEvent, applySnapshot, setPlan } = usePlanner()

/** 本地日期格式化为 YYYY-MM-DD（不要用 toISOString，它是 UTC，在 UTC+8 会退一天）。 */
function formatLocalDate(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

const today = formatLocalDate(new Date())

const form = reactive({
  cities: [{ city: '杭州', days: 3 }] as CityStay[],
  start_date: today,
  budget: '' as number | '',
  hours: 10,
  transportation: '高铁',
  accommodation: '经济型酒店',
  preferences: [] as string[],
  free_text_input: '',
})

const transportations = ['高铁', '飞机', '自驾', '大巴', '步行', '公交', '地铁']
const accommodations = ['经济型酒店', '舒适型酒店', '高档酒店', '民宿']
const preferenceOptions = ['自然风光', '人文历史', '美食', '博物馆', '亲子', '购物', '摄影', '夜生活']

const error = ref('')
const history = ref<TripHistoryItem[]>([])
let closeStream: (() => void) | null = null

const totalDays = computed(() => form.cities.reduce((sum, stay) => sum + stay.days, 0))
const canSubmit = computed(() => form.cities.every((stay) => stay.city.trim()) && state.status !== 'running')

const endDate = computed(() => {
  const start = new Date(`${form.start_date}T00:00:00`)
  start.setDate(start.getDate() + Math.max(0, totalDays.value - 1))
  return formatLocalDate(start)
})

function addCity() {
  if (form.cities.length >= 6) return
  form.cities.push({ city: '', days: 2 })
}
function removeCity(index: number) {
  form.cities.splice(index, 1)
}
function togglePreference(pref: string) {
  const i = form.preferences.indexOf(pref)
  if (i >= 0) form.preferences.splice(i, 1)
  else form.preferences.push(pref)
}

async function submit() {
  error.value = ''
  retryError.value = ''
  if (!form.start_date) {
    error.value = '请选择出发日期'
    return
  }
  if (!(form.hours >= 1 && form.hours <= 24) || (form.budget !== '' && form.budget <= 0)) {
    error.value = '每日时长需在 1 到 24 小时之间，预算需大于零或留空'
    return
  }
  closeStream?.()
  reset()
  state.status = 'running'
  state.startedAt = Date.now()

  try {
    const { close, taskId } = await generateTripPlan(
      {
        city: form.cities[0]?.city ?? '',
        cities: form.cities.map((stay) => ({ city: stay.city.trim(), days: stay.days })),
        start_date: form.start_date,
        end_date: endDate.value,
        travel_days: totalDays.value,
        budget_limit: form.budget === '' ? undefined : form.budget,
        daily_minutes: Math.round(form.hours * 60),
        transportation: form.transportation,
        accommodation: form.accommodation,
        preferences: form.preferences,
        free_text_input: form.free_text_input,
        language: 'zh',
      },
      {
        onSnapshot: applySnapshot,
        onEvent: applyEvent,
        onDone: (plan, planId) => {
          setPlan(plan, planId)
          void refreshHistory()
        },
        onError: (message) => {
          state.status = 'failed'
          state.error = message
          state.finishedAt = Date.now()
        },
      },
    )
    closeStream = close
    state.taskId = taskId
  } catch (err) {
    state.status = 'failed'
    state.error = (err as Error).message
    state.finishedAt = Date.now()
  }
}

async function refreshHistory() {
  history.value = await getTripHistory()
}

const retrying = ref<number | null>(null)
const retryError = ref('')
async function retryDay(index: number) {
  const id = state.planId
  const version = state.plan?.recovery?.version
  if (!id || !version || retrying.value !== null) return
  retrying.value = index
  retryError.value = ''
  try {
    const result = await retryTripDay(id, index, version)
    if (state.planId === id && state.plan?.recovery?.version === version) setPlan(result.data, id)
    await refreshHistory()
  } catch (err) {
    if (state.planId === id) retryError.value = (err as Error).message
  } finally {
    retrying.value = null
  }
}

async function openHistory(planId: string) {
  retryError.value = ''
  closeStream?.()
  const plan = await getHistoryPlan(planId)
  if (plan) setPlan(plan, planId)
}

/** 对话中局部修改行程后，用返回的新计划刷新视图（保留原 planId）。 */
function onPlanUpdated(plan: NonNullable<typeof state.plan>) {
  setPlan(plan, state.planId)
}
onMounted(refreshHistory)
</script>

<style scoped>
.home { display: flex; flex-direction: column; gap: 28px; }
.hero { padding: 20px 0 0; max-width: 720px; }
.hero h1 { font-size: clamp(30px, 4.4vw, 50px); line-height: 1.12; margin: 14px 0 12px; }
.lead { font-size: 16px; max-width: 560px; }
.grid { display: grid; grid-template-columns: minmax(0, 1fr) 380px; gap: 20px; align-items: start; }
.limits { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
.form { display: flex; flex-direction: column; gap: 18px; }
.form-head { display: flex; align-items: baseline; justify-content: space-between; }
.form-head h2 { font-size: 20px; }
.small { font-size: 12.5px; }
.stays { display: flex; flex-direction: column; gap: 10px; }
.stay { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: 10px; align-items: center; }
.stepper { display: flex; align-items: center; gap: 8px; border: 1px solid var(--line); border-radius: 999px; padding: 3px 6px; background: var(--paper); }
.add-city { align-self: flex-start; }
.row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.prefs { display: flex; flex-wrap: wrap; gap: 8px; }
.pref { cursor: pointer; }
.pref.on { background: var(--ink); color: var(--paper); border-color: var(--ink); }
.error { color: var(--accent); font-size: 13.5px; }
.submit { align-self: flex-start; }
.side { display: flex; flex-direction: column; gap: 14px; }
.history ul { list-style: none; margin: 10px 0 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.history li { display: flex; flex-direction: column; gap: 2px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 10px; cursor: pointer; background: var(--paper); }
.history li:hover { border-color: var(--ink); }
.history h3 { font-size: 16px; }
.fail h3 { font-size: 16px; margin-bottom: 6px; }
.result { display: flex; flex-direction: column; gap: 14px; }
.result-head { display: flex; align-items: center; justify-content: space-between; }
.result-head h2 { font-size: 24px; }
.fade-enter-active { transition: opacity 0.4s ease, transform 0.4s ease; }
.fade-enter-from { opacity: 0; transform: translateY(8px); }
@media (max-width: 960px) {
  .grid { grid-template-columns: 1fr; }
  .row { grid-template-columns: 1fr 1fr; }
}
</style>
