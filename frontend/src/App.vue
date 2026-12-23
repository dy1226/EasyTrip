<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { getRuntimeApiBaseUrl, setSessionUser } from '@/services/api'

type Session = {
  enabled: boolean
  signup?: boolean
  user?: { id: string; username: string; role: 'admin' | 'user' }
  usage?: { used: number; held: number; remaining: number; estimatedCny: number | null }
}
const router = useRouter()
const session = ref<Session>()
const ready = computed(() => session.value?.enabled === false || !!session.value?.user)
const admin = computed(() => !session.value?.enabled || session.value?.user?.role === 'admin')
const username = ref(''), password = ref(''), error = ref('')
const signup = ref(false), busy = ref(false)
async function auth(action: string, body?: object) {
  const res = await fetch(getRuntimeApiBaseUrl() + '/api/auth/' + action, {
    credentials: 'include', cache: 'no-store',
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.message || '请求失败，请重试')
  return data
}
function expired() {
  generation++
  setSessionUser('')
  session.value = { enabled: true, signup: session.value?.signup }
  error.value = '会话已失效，请重新登录'
}
let generation = 0
const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('easytrip-auth')
if (channel) channel.onmessage = () => location.reload()
async function refresh() {
  const current = ++generation
  error.value = ''
  try {
    const next: Session = await auth('me')
    if (current !== generation) return
    if (typeof next.enabled !== 'boolean') throw new Error()
    if (session.value?.user && session.value.user.id !== next.user?.id) return location.reload()
    setSessionUser(next.user?.id || '')
    session.value = next
  } catch { error.value = '无法获取账号状态，请检查后端连接' }
}
async function submit(logout = false) {
  busy.value = true
  error.value = ''
  try {
    if (logout) {
      await auth('logout', {})
      channel?.postMessage('logout')
      location.reload()
      return
    }
    await auth(signup.value ? 'register' : 'login', { username: username.value, password: password.value })
    channel?.postMessage('login')
    password.value = ''
    await refresh()
    if (!ready.value && !error.value) error.value = '未收到会话，请检查 Cookie 设置'
    if (!admin.value) await router.replace('/')
  } catch (e) { error.value = e instanceof Error ? e.message : '请求失败' }
  finally { busy.value = false }
}
onMounted(() => {
  window.addEventListener('session-expired', expired)
  window.addEventListener('usage-changed', refresh)
  void refresh()
})
onUnmounted(() => {
  window.removeEventListener('session-expired', expired)
  window.removeEventListener('usage-changed', refresh)
  channel?.close()
})
</script>

<template>
  <div class="shell">
    <header class="topbar">
      <div class="brand" @click="$router.push('/')">
        <span class="brand-mark">星</span>
        <div>
          <div class="brand-name">EasyTrip</div>
          <div class="brand-sub">pi travel planner</div>
        </div>
      </div>
      <nav v-if="ready" class="topbar-actions">
        <router-link to="/" class="btn btn-ghost btn-sm" active-class="active">规划</router-link>
        <router-link v-if="admin" to="/settings" class="btn btn-ghost btn-sm" active-class="active">设置</router-link>
        <template v-if="session?.user">
          <button class="btn btn-ghost btn-sm" title="刷新今日用量" @click="refresh">
            {{ session.user.username }} · 剩余 {{ session.usage?.remaining.toLocaleString() }} Token ↻
          </button>
          <button class="btn btn-sm" :disabled="busy" @click="submit(true)">退出</button>
        </template>
      </nav>
    </header>
    <main class="content">
      <p v-if="error" role="alert">{{ error }}</p>
      <template v-if="ready">
        <div v-if="session?.usage" class="usage">
          今日已用 {{ session.usage.used.toLocaleString() }} · 预留 {{ session.usage.held.toLocaleString() }} Token
          <span v-if="session.usage.estimatedCny != null"> · 估算 ¥{{ session.usage.estimatedCny.toFixed(4) }}</span>
          · 北京时间 08:00 重置
        </div>
        <router-view v-if="admin || $route.name !== 'Settings'" />
        <p v-else>仅管理员可访问设置。<router-link to="/">返回规划</router-link></p>
      </template>
      <form v-else-if="session" class="signin" @submit.prevent="submit()">
        <h1>{{ signup ? '创建账号' : '登录 EasyTrip' }}</h1>
        <label>用户名<input v-model.trim="username" autocomplete="username" required pattern="[a-zA-Z0-9_\-]{3,32}" placeholder="3–32 位字母、数字、下划线或短横线" /></label>
        <label>密码<input v-model="password" type="password" :autocomplete="signup ? 'new-password' : 'current-password'" required minlength="12" maxlength="128" placeholder="至少 12 位" /></label>
        <button class="btn btn-accent" :disabled="busy">{{ signup ? '注册并登录' : '登录' }}</button>
        <button v-if="session.signup" class="btn btn-ghost" type="button" :disabled="busy" @click="signup = !signup; error = ''">{{ signup ? '已有账号，去登录' : '创建账号' }}</button>
      </form>
      <button v-else-if="error" class="btn" @click="refresh">重试</button>
      <p v-else>正在读取账号…</p>
    </main>
  </div>
</template>

<style scoped>
.topbar, .topbar-actions { flex-wrap: wrap; }
.signin { display: grid; gap: 18px; max-width: 410px; margin: 8vh auto; background: var(--paper); border: 1px solid var(--line); border-radius: var(--radius); padding: 32px; box-shadow: var(--shadow); }
.signin input { display: block; margin-top: 6px; width: 100%; padding: 12px; border: 1px solid var(--line); border-radius: 8px; }
.usage { color: var(--ink-soft); font-size: 13px; margin-bottom: 18px; text-align: right; }
[role=alert] { color: var(--accent); text-align: center; }
.active { border-color: var(--line); }
</style>
