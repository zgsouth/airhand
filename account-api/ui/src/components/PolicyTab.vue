<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import { Plus, RefreshCw, Save } from 'lucide-vue-next';
import AppTabs from './AppTabs.vue';
import {
  api,
  currentReleaseApp,
  currentReleaseSlug,
  loadReleaseApps,
  loadPolicies,
  state,
  selectReleaseApp,
} from '../store';
import { platformLabel } from '../utils';

const draft = ref([]);
const savingPlatform = ref('');
const newPlatform = ref('');
const message = ref('');
const messageKind = ref('');

const current = computed(() => currentReleaseApp());
const currentSlug = computed(() => currentReleaseSlug());

watch(() => state.policies, (rows) => {
  draft.value = (rows || []).map((row) => ({
    platform: row.platform,
    auto_check: Boolean(row.auto_check),
    min_version: row.min_version || '',
  }));
}, { immediate: true, deep: true });

function setMessage(text, kind = '') {
  message.value = text;
  messageKind.value = kind;
}

async function chooseApp(slug) {
  setMessage('');
  try {
    await selectReleaseApp(slug);
  } catch (error) {
    if (!error.unauthorized) setMessage(error.message, 'bad');
  }
}

async function refresh() {
  try {
    await loadPolicies();
  } catch (error) {
    if (!error.unauthorized) setMessage(error.message, 'bad');
  }
}

async function save(row) {
  savingPlatform.value = row.platform;
  try {
    await api(
      `/admin/policy/${encodeURIComponent(row.platform)}?app=${encodeURIComponent(currentSlug.value)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          auto_check: row.auto_check,
          min_version: row.min_version.trim(),
        }),
      },
    );
    setMessage(`${current.value?.name || ''} · ${platformLabel(row.platform)} 已保存`, 'good');
    await loadPolicies();
  } catch (error) {
    if (!error.unauthorized) setMessage(error.message, 'bad');
  } finally {
    savingPlatform.value = '';
  }
}

async function addPlatform() {
  const platform = newPlatform.value.trim().toLowerCase();
  if (!platform) return setMessage('填写平台标识', 'bad');
  try {
    await api(
      `/admin/policy/${encodeURIComponent(platform)}?app=${encodeURIComponent(currentSlug.value)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ auto_check: true, min_version: '' }),
      },
    );
    newPlatform.value = '';
    setMessage(`已添加 ${platformLabel(platform)} 策略`, 'good');
    await loadReleaseApps();
  } catch (error) {
    if (!error.unauthorized) setMessage(error.message, 'bad');
  }
}

async function ensureLoaded() {
  if (!state.releaseApps.length) {
    try {
      await loadReleaseApps();
    } catch (error) {
      if (!error.unauthorized) setMessage(error.message, 'bad');
    }
  }
}

onMounted(ensureLoaded);
</script>

<template>
  <section class="card">
    <div class="section-head">
      <h2>更新策略</h2>
      <button title="刷新策略" @click="refresh">
        <RefreshCw :size="15" />
        刷新
      </button>
    </div>

    <label>发布应用（点击切换）</label>
    <AppTabs :apps="state.releaseApps" :selected="currentSlug" @select="chooseApp" />

    <p class="hint" style="margin: 12px 0">
      配置当前应用每个平台客户端启动时如何检查更新、最低可用版本。新增的平台会自动加入应用平台列表。
    </p>

    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th style="width: 150px">平台</th>
            <th style="width: 170px">启动时自动检查</th>
            <th>最低可用版本</th>
            <th style="width: 100px">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!draft.length">
            <td colspan="4" class="empty">还没有策略</td>
          </tr>
          <tr v-for="row in draft" :key="row.platform">
            <td><span class="pill">{{ platformLabel(row.platform) }}</span></td>
            <td>
              <label style="display: flex; align-items: center; gap: 7px; margin: 0; color: var(--ink)">
                <input v-model="row.auto_check" type="checkbox" />
                启动时自动查
              </label>
            </td>
            <td>
              <input
                v-model="row.min_version"
                type="text"
                placeholder="留空 = 不强制"
                style="max-width: 220px"
              />
            </td>
            <td>
              <button
                :disabled="savingPlatform === row.platform"
                title="保存策略"
                @click="save(row)"
              >
                <Save :size="14" />
                保存
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="row" style="margin-top: 12px">
      <div style="width: min(260px, 100%)">
        <input v-model="newPlatform" type="text" placeholder="新增平台标识，例如 custom-os" />
      </div>
      <button @click="addPlatform">
        <Plus :size="15" />
        添加平台策略
      </button>
      <span class="msg" :class="messageKind" style="margin: 0">{{ message }}</span>
    </div>

    <p class="hint" style="margin-top: 14px; line-height: 1.8">
      <b>自动检查</b>：开启后客户端每次启动查一次，运行期间不轮询；发现新版会弹窗，可以稍后或忽略此版本。<br />
      <b>最低可用版本</b>：低于此版本的客户端会被强制更新或退出。留空表示不强制。
    </p>
  </section>
</template>
