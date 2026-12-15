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
      <nav class="topbar-actions">
        <router-link to="/" class="btn btn-ghost btn-sm" active-class="active">规划</router-link>
        <router-link to="/settings" class="btn btn-ghost btn-sm" active-class="active">设置</router-link>
      </nav>
    </header>
    <main class="content">
      <router-view />
    </main>
  </div>
</template>

<style scoped>
.active { border-color: var(--line); }
</style>
