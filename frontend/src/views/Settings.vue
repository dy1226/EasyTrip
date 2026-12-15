<template>
  <div class="settings">
    <header class="settings-head">
      <h1>设置</h1>
      <button class="btn" @click="save" :disabled="saving">{{ saving ? '保存中…' : '保存' }}</button>
    </header>

    <div class="grid">
      <section class="card">
        <h2>连接</h2>
        <div class="field">
          <label>后端地址</label>
          <input v-model="form.api_base_url" class="input mono" placeholder="http://localhost:7860" />
        </div>
        <div class="field">
          <label>高德 Web JS Key（地图展示）</label>
          <input v-model="form.vite_amap_web_js_key" class="input mono" />
        </div>
        <div class="field">
          <label>高德 Web 服务 Key（后端已掩码，留空表示不修改）</label>
          <input v-model="form.vite_amap_web_key" class="input mono" placeholder="••••••••" />
        </div>
      </section>

      <section class="card">
        <h2>模型</h2>
        <div class="field">
          <label>API Key（留空表示不修改）</label>
          <input v-model="form.openai_api_key" class="input mono" type="password" placeholder="••••••••" />
        </div>
        <div class="field">
          <label>Base URL</label>
          <input v-model="form.openai_base_url" class="input mono" />
        </div>
        <div class="field">
          <label>默认模型</label>
          <input v-model="form.openai_model" class="input mono" />
        </div>
        <div class="row">
          <div class="field">
            <label>规划模型（可选）</label>
            <input v-model="form.planner_model_id" class="input mono" placeholder="覆盖默认模型" />
          </div>
          <div class="field">
            <label>搜集模型（可选）</label>
            <input v-model="form.collector_model_id" class="input mono" placeholder="覆盖默认模型" />
          </div>
        </div>
      </section>
    </div>

    <p v-if="message" class="status" :class="{ err: isError }">{{ message }}</p>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import type { RuntimeSettings } from '@/types'
import { getRuntimeSettings, saveRuntimeSettings } from '@/services/api'

const form = reactive<RuntimeSettings>({
  api_base_url: '',
  vite_amap_web_key: '',
  vite_amap_web_js_key: '',
  openai_api_key: '',
  openai_base_url: '',
  openai_model: '',
  planner_model_id: '',
  collector_model_id: '',
})

const saving = ref(false)
const message = ref('')
const isError = ref(false)

async function load() {
  try {
    Object.assign(form, await getRuntimeSettings())
  } catch (error) {
    message.value = (error as Error).message
    isError.value = true
  }
}

async function save() {
  saving.value = true
  message.value = ''
  try {
    Object.assign(form, await saveRuntimeSettings({ ...form }))
    message.value = '已保存，新的配置将在下一次规划时生效。'
    isError.value = false
  } catch (error) {
    message.value = (error as Error).message
    isError.value = true
  } finally {
    saving.value = false
  }
}

onMounted(load)
</script>

<style scoped>
.settings { display: flex; flex-direction: column; gap: 20px; }
.settings-head { display: flex; align-items: center; justify-content: space-between; }
.settings-head h1 { font-size: 30px; }
.grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; }
.card { display: flex; flex-direction: column; gap: 14px; }
.card h2 { font-size: 18px; }
.row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.status { font-size: 14px; color: var(--ok); }
.status.err { color: var(--accent); }
@media (max-width: 860px) { .grid { grid-template-columns: 1fr; } }
</style>
