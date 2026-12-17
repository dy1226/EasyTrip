<template>
  <section class="dock card">
    <header class="dock-head">
      <h3>行程管家</h3>
      <div class="dock-actions">
        <button class="btn btn-ghost btn-sm" title="新建对话" @click="newConversation">新对话</button>
        <button class="btn btn-ghost btn-sm" @click="collapsed = !collapsed">
          {{ collapsed ? '展开' : '收起' }}
        </button>
      </div>
    </header>

    <div v-show="!collapsed" class="dock-body">
      <ul v-if="conversations.length > 1" class="conversations">
        <li
          v-for="item in conversations"
          :key="item.id"
          :class="{ active: item.id === conversationId }"
          @click="openConversation(item.id)"
        >
          <span class="title">{{ item.title }}</span>
          <button class="del" title="删除对话" @click.stop="removeConversation(item.id)">×</button>
        </li>
      </ul>

      <div ref="listEl" class="messages">
        <p v-if="messages.length === 0" class="muted hint">
          围绕当前行程提问，例如「第三天适合安排夜宵吗？」「把第二天的景点换成博物馆」。
        </p>
        <div v-for="(msg, i) in messages" :key="i" class="msg" :class="msg.role">
          <span class="who">{{ msg.role === 'user' ? '我' : '星' }}</span>
          <p>{{ msg.content }}</p>
        </div>
        <p v-if="pending" class="muted hint">{{ patchHint ? '正在修改行程…' : '思考中…' }}</p>
      </div>

      <form class="composer" @submit.prevent="send">
        <input v-model="draft" class="input" placeholder="向行程管家提问…" :disabled="pending" />
        <label v-if="plan" class="patch-toggle" title="让 AI 直接修改行程">
          <input v-model="patchMode" type="checkbox" :disabled="pending" />
          改行程
        </label>
        <button class="btn btn-accent" type="submit" :disabled="pending || !draft.trim()">
          {{ pending ? '处理中' : '发送' }}
        </button>
      </form>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import type { ChatMessage, ConversationItem, TripPlan } from '@/types'
import {
  deleteConversation,
  listConversationMessages,
  listConversations,
  sendChat,
} from '@/services/api'

const props = defineProps<{ planId?: string | null; plan?: TripPlan | null; language?: string }>()
const emit = defineEmits<{ (e: 'plan-updated', plan: TripPlan): void }>()

const collapsed = ref(false)
const draft = ref('')
const pending = ref(false)
const patchMode = ref(false)
const messages = ref<ChatMessage[]>([])
const conversations = ref<ConversationItem[]>([])
const conversationId = ref<string | undefined>(undefined)
const listEl = ref<HTMLElement | null>(null)

const patchHint = computed(() => patchMode.value && Boolean(props.plan))

async function scrollToEnd() {
  await nextTick()
  if (listEl.value) listEl.value.scrollTop = listEl.value.scrollHeight
}

async function refreshConversations() {
  conversations.value = await listConversations()
}

async function openConversation(id: string) {
  if (pending.value) return
  conversationId.value = id
  messages.value = await listConversationMessages(id)
  await scrollToEnd()
}

function newConversation() {
  conversationId.value = undefined
  messages.value = []
}

async function removeConversation(id: string) {
  if (await deleteConversation(id)) {
    if (conversationId.value === id) newConversation()
    await refreshConversations()
  }
}

async function send() {
  const text = draft.value.trim()
  if (!text || pending.value) return
  messages.value.push({ role: 'user', content: text })
  draft.value = ''
  pending.value = true
  await scrollToEnd()

  const result = await sendChat({
    message: text,
    plan: props.plan ?? null,
    plan_id: patchMode.value ? props.planId || undefined : undefined,
    // 服务端有会话时以服务端历史为准，这里只在无会话时可作兼容回退。
    history: conversationId.value ? undefined : messages.value.slice(-6),
    language: props.language,
    conversation_id: conversationId.value,
    mode: patchMode.value && props.plan ? 'patch' : 'chat',
  })

  if (result.conversation_id) conversationId.value = result.conversation_id
  messages.value.push({ role: 'assistant', content: result.response })
  // 局部修改成功：把新计划交给父组件更新行程视图。
  if (result.plan) emit('plan-updated', result.plan)
  pending.value = false
  await refreshConversations()
  await scrollToEnd()
}

onMounted(async () => {
  await refreshConversations()
  // 进入页面时续接最近的会话。
  const latest = conversations.value[0]
  if (latest) await openConversation(latest.id)
})
</script>

<style scoped>
.dock { position: fixed; right: 24px; bottom: 24px; width: min(420px, calc(100vw - 32px)); z-index: 40; padding: 14px 16px; }
.dock-head { display: flex; align-items: center; justify-content: space-between; }
.dock-head h3 { font-size: 16px; }
.dock-actions { display: flex; gap: 6px; }
.dock-body { margin-top: 10px; }
.conversations { list-style: none; margin: 0 0 8px; padding: 0; max-height: 96px; overflow-y: auto; border-bottom: 1px solid var(--line); }
.conversations li { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 6px; font-size: 12.5px; cursor: pointer; border-radius: 6px; color: var(--ink-soft); }
.conversations li:hover { background: var(--paper-deep); }
.conversations li.active { background: var(--paper-deep); color: var(--ink); }
.conversations .title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.conversations .del { border: none; background: none; cursor: pointer; color: var(--ink-soft); font-size: 14px; line-height: 1; }
.messages { max-height: 280px; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; padding-right: 4px; }
.hint { font-size: 13px; margin: 4px 0 10px; }
.msg { display: flex; gap: 8px; font-size: 13.5px; }
.msg p { margin: 0; white-space: pre-wrap; }
.msg.user p { color: var(--ink); }
.msg.assistant p { color: var(--ink-soft); }
.who { flex: none; width: 20px; height: 20px; border-radius: 50%; display: grid; place-items: center; font-size: 11px; background: var(--paper-deep); border: 1px solid var(--line); }
.msg.user .who { background: var(--ink); color: var(--paper); border-color: var(--ink); }
.composer { display: flex; align-items: center; gap: 8px; margin-top: 12px; }
.composer .input { flex: 1; }
.patch-toggle { display: flex; align-items: center; gap: 4px; font-size: 12px; color: var(--ink-soft); white-space: nowrap; cursor: pointer; }
@media (max-width: 720px) { .dock { right: 14px; bottom: 14px; } }
</style>
