<template>
  <section class="card memory">
    <header class="mem-head">
      <h3>偏好记忆</h3>
      <button class="btn btn-ghost btn-sm" :disabled="items.length === 0" @click="clearAll">清空</button>
    </header>
    <p class="muted small">
      记忆会随出行自动提取，并在一段时间未使用后衰减遗忘。权重越高越常被注入规划提示词。
    </p>

    <ul v-if="items.length" class="mem-list">
      <li v-for="item in items" :key="item.memoryId">
        <div class="mem-main">
          <p>{{ item.content }}</p>
          <span class="mono muted small">{{ item.source }} · w={{ item.weight.toFixed(1) }}</span>
        </div>
        <div class="wbar"><span :style="{ width: `${Math.min(100, item.weight * 10)}%` }" /></div>
        <button class="btn btn-ghost btn-sm" @click="remove(item.memoryId)">删除</button>
      </li>
    </ul>
    <p v-else class="muted small empty">暂无记忆。完成一次旅行规划后会自动积累。</p>
  </section>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { MemoryItem } from '@/types'
import { clearUserMemory, deleteMemoryItem, getOrCreateUserId, listUserMemory } from '@/services/api'

const items = ref<MemoryItem[]>([])
const userId = getOrCreateUserId()

async function refresh() {
  items.value = await listUserMemory(userId)
}

async function remove(memoryId: string) {
  await deleteMemoryItem(userId, memoryId)
  await refresh()
}

async function clearAll() {
  await clearUserMemory(userId)
  items.value = []
}

onMounted(refresh)
defineExpose({ refresh })
</script>

<style scoped>
.mem-head { display: flex; align-items: center; justify-content: space-between; }
.mem-head h3 { font-size: 16px; }
.small { font-size: 12.5px; }
.mem-list { list-style: none; margin: 12px 0 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
.mem-list li { display: grid; grid-template-columns: minmax(0, 1fr) 90px auto; align-items: center; gap: 10px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 10px; background: var(--paper); }
.mem-main p { margin: 0; font-size: 13.5px; }
.wbar { height: 5px; background: var(--paper-deep); border-radius: 999px; overflow: hidden; }
.wbar span { display: block; height: 100%; background: var(--accent); border-radius: inherit; }
.empty { margin-top: 10px; }
</style>
