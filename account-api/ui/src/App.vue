<script setup>
import { computed, onMounted, ref } from 'vue';
import {
  AppWindow,
  Bell,
  Layers3,
  LogOut,
  RefreshCw,
  Settings2,
  Smartphone,
  Upload,
} from 'lucide-vue-next';
import LoginView from './components/LoginView.vue';
import DevicesTab from './components/DevicesTab.vue';
import NotificationsTab from './components/NotificationsTab.vue';
import ReleasesTab from './components/ReleasesTab.vue';
import PolicyTab from './components/PolicyTab.vue';
import AppsTab from './components/AppsTab.vue';
import { logout, refreshAll, state } from './store';

const refreshing = ref(false);

const tabItems = computed(() => [
  { id: 'devices', label: '设备管理', icon: Smartphone, count: state.devices.length },
  { id: 'notifications', label: '通知下发', icon: Bell, count: state.notifications.length },
  { id: 'releases', label: '发布管理', icon: Upload, count: state.releases.length },
  { id: 'policy', label: '更新策略', icon: Settings2, count: 0 },
  { id: 'apps', label: '软件管理', icon: AppWindow, count: state.apps.length },
]);

const components = {
  devices: DevicesTab,
  notifications: NotificationsTab,
  releases: ReleasesTab,
  policy: PolicyTab,
  apps: AppsTab,
};

const activeComponent = computed(() => components[state.tab] || DevicesTab);

async function refresh() {
  if (refreshing.value) return;
  refreshing.value = true;
  try {
    await refreshAll();
  } catch {
    // refreshAll stores a user-facing error in state.dashboardError.
  } finally {
    refreshing.value = false;
  }
}

onMounted(() => {
  if (state.token) void refresh();
});
</script>

<template>
  <LoginView v-if="!state.token" />
  <main v-else class="page">
    <header class="topbar">
      <div class="brand">
        <span class="brand-mark"><Layers3 :size="18" /></span>
        <h1>Airhand 管理台</h1>
      </div>
      <span class="spacer"></span>
      <span v-if="state.username" class="who">已登录：{{ state.username }}</span>
      <button title="刷新全部数据" :disabled="refreshing" @click="refresh">
        <RefreshCw :size="15" :class="{ spin: refreshing }" />
        刷新
      </button>
      <button title="退出登录" @click="logout()">
        <LogOut :size="15" />
        退出
      </button>
    </header>

    <nav class="tabs">
      <button
        v-for="item in tabItems"
        :key="item.id"
        :class="{ on: state.tab === item.id }"
        @click="state.tab = item.id"
      >
        <component :is="item.icon" :size="15" />
        {{ item.label }}
        <span v-if="item.count" class="count">({{ item.count }})</span>
      </button>
    </nav>

    <p v-if="state.dashboardError" class="msg bad">{{ state.dashboardError }}</p>

    <component :is="activeComponent" />
  </main>
</template>

<style>
.spin {
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
