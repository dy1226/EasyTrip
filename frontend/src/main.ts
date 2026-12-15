import { createApp } from 'vue'
import { createRouter, createWebHistory } from 'vue-router'
import './styles/theme.css'
import App from './App.vue'

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'Home', component: () => import('./views/Home.vue') },
    { path: '/settings', name: 'Settings', component: () => import('./views/Settings.vue') },
  ],
})

createApp(App).use(router).mount('#app')
