import { reactive, computed } from 'vue'
import type { Activity, TaskEvent, TaskSnapshot, TripPlan } from '@/types'

/**
 * 规划流程的状态容器（组合式函数，不引入 Pinia）：
 * 单页内 Home -> 实时活动流 -> 行程结果 -> 对话。
 */

const MAX_FEED = 80

export const plannerState = reactive({
  taskId: '' as string,
  status: 'idle' as 'idle' | 'running' | 'partial' | 'completed' | 'failed' | 'cancelled',
  stage: 'submitted' as string,
  progress: 0,
  message: '',
  feed: [] as Activity[],
  plan: null as TripPlan | null,
  planId: '' as string,
  error: '' as string,
  startedAt: 0,
  finishedAt: 0,
})

export function usePlanner() {
  const isRunning = computed(() => plannerState.status === 'running')
  const elapsedMs = computed(() =>
    plannerState.startedAt
      ? (plannerState.finishedAt || Date.now()) - plannerState.startedAt
      : 0,
  )

  function reset(): void {
    plannerState.taskId = ''
    plannerState.status = 'idle'
    plannerState.stage = 'submitted'
    plannerState.progress = 0
    plannerState.message = ''
    plannerState.feed = []
    plannerState.plan = null
    plannerState.planId = ''
    plannerState.error = ''
    plannerState.startedAt = 0
    plannerState.finishedAt = 0
  }

  function mergeActivity(activity: Activity): void {
    const index = plannerState.feed.findIndex((item) => item.id === activity.id)
    if (index >= 0) plannerState.feed[index] = { ...plannerState.feed[index], ...activity }
    else plannerState.feed.push(activity)
    if (plannerState.feed.length > MAX_FEED) plannerState.feed.splice(0, plannerState.feed.length - MAX_FEED)
  }

  function applyEvent(event: TaskEvent): void {
    plannerState.stage = event.stage
    plannerState.progress = event.progress
    plannerState.message = event.message
    if (event.status !== 'running' && event.status !== 'queued') {
      plannerState.status = event.status
    } else if (plannerState.status === 'idle') {
      plannerState.status = 'running'
      plannerState.startedAt = Date.now()
    }
    if (event.activity) mergeActivity(event.activity)
    if ((event.status === 'completed' || event.status === 'partial') && event.result) {
      plannerState.plan = event.result.data
      plannerState.planId = event.result.plan_id
      plannerState.finishedAt = Date.now()
      plannerState.progress = 100
    }
    if (event.status === 'failed' || event.status === 'cancelled') {
      plannerState.error = event.error || event.message
      plannerState.finishedAt = Date.now()
    }
  }

  function applySnapshot(snapshot: TaskSnapshot): void {
    plannerState.taskId = snapshot.task_id
    plannerState.status = snapshot.status === 'queued' ? 'running' : snapshot.status
    plannerState.stage = snapshot.stage
    plannerState.progress = snapshot.progress
    plannerState.message = snapshot.message
    plannerState.feed = [...snapshot.activities]
    if (snapshot.result) {
      plannerState.plan = snapshot.result.data
      plannerState.planId = snapshot.result.plan_id
    }
    if (snapshot.error) plannerState.error = snapshot.error
    if (!plannerState.startedAt) plannerState.startedAt = snapshot.created_at
  }

  function setPlan(plan: TripPlan, planId: string): void {
    plannerState.plan = plan
    plannerState.planId = planId
    plannerState.status = plan.recovery ? 'partial' : 'completed'
    plannerState.message = plan.recovery ? `还有 ${plan.recovery.failed.length} 天待修复` : '旅行计划生成完成'
    plannerState.progress = 100
    plannerState.finishedAt = Date.now()
  }

  return { state: plannerState, isRunning, elapsedMs, reset, applyEvent, applySnapshot, setPlan }
}
