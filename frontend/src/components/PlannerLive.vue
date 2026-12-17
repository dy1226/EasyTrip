<template>
  <section class="live card">
    <header class="live-head">
      <div class="pulse" :class="{ active: isRunning, done: state.status === 'completed', failed: state.status === 'failed' }" />
      <div class="live-title">
        <h3>{{ title }}</h3>
        <p class="muted">{{ state.message || '等待开始…' }}</p>
      </div>
      <div class="live-meta mono">{{ progress }}%</div>
    </header>

    <div class="bar"><div class="bar-fill" :class="{ failed: state.status === 'failed' }" :style="{ width: `${progress}%` }" /></div>

    <ul v-if="state.feed.length" class="feed">
      <li v-for="item in reversedFeed" :key="item.id + item.phase" :class="{ err: item.is_error }">
        <span class="dot" />
        <span class="tool">{{ item.label || item.tool }}</span>
        <span v-if="item.phase === 'end' && item.duration_ms !== undefined" class="mono dur">
          {{ (item.duration_ms / 1000).toFixed(1) }}s
        </span>
        <span v-else-if="item.phase === 'start'" class="mono dur running">进行中</span>
      </li>
    </ul>
    <p v-else class="muted empty">子 agent 的每次工具调用都会实时出现在这里。</p>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { usePlanner } from '@/composables/usePlanner'

const { state, isRunning } = usePlanner()

const progress = computed(() => Math.round(state.progress))
const title = computed(() => {
  if (state.status === 'partial') return '行程部分完成'
  if (state.status === 'completed') return '规划完成'
  if (state.status === 'failed') return '规划失败'
  if (state.status === 'cancelled') return '已取消'
  if (state.status === 'running') return '规划进行中'
  return '实时活动流'
})
const reversedFeed = computed(() => [...state.feed].reverse())
</script>

<style scoped>
.live { padding: 20px 22px; }
.live-head { display: flex; align-items: center; gap: 14px; }
.live-title h3 { font-size: 20px; }
.live-title p { margin: 2px 0 0; font-size: 13px; }
.live-meta { font-size: 22px; font-weight: 600; margin-left: auto; }

.pulse { width: 12px; height: 12px; border-radius: 50%; background: var(--ink-faint); flex: none; }
.pulse.active { background: var(--accent); animation: breathe 1.4s ease-in-out infinite; }
.pulse.done { background: var(--ok); }
.pulse.failed { background: var(--warn); }
@keyframes breathe { 50% { transform: scale(1.6); opacity: 0.5; } }

.bar { height: 6px; border-radius: 999px; background: var(--paper-deep); margin: 14px 0 12px; overflow: hidden; }
.bar-fill { height: 100%; background: var(--ink); border-radius: inherit; transition: width 0.4s ease; }
.bar-fill.failed { background: var(--warn); }

.feed { list-style: none; margin: 0; padding: 0; max-height: 240px; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; }
.feed li { display: flex; align-items: center; gap: 10px; font-size: 13.5px; padding: 5px 8px; border-radius: 8px; background: var(--paper); }
.feed li.err { background: #f7e5e0; color: var(--accent); }
.dot { width: 6px; height: 6px; border-radius: 50%; background: var(--sea); flex: none; }
.tool { flex: 1; }
.dur { color: var(--ink-faint); font-size: 12px; }
.dur.running { color: var(--sea); }
.empty { font-size: 13px; margin: 6px 0 0; }
</style>
