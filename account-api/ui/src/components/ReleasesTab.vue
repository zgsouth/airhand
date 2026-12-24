<script setup>
import { computed, onMounted, reactive, ref, watch } from 'vue';
import {
  Check,
  Download,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from 'lucide-vue-next';
import AppTabs from './AppTabs.vue';
import UploadTokensPanel from './UploadTokensPanel.vue';
import {
  api,
  currentReleaseApp,
  currentReleaseSlug,
  loadReleaseApps,
  state,
  selectReleaseApp,
} from '../store';
import {
  PLATFORM_OPTIONS,
  formatSize,
  platformLabel,
} from '../utils';

const newAppName = ref('');
const newAppSlug = ref('');
const appMessage = ref('');
const appMessageKind = ref('');
const uploadMessage = ref('');
const uploadMessageKind = ref('');
const releaseMessage = ref('');
const releaseMessageKind = ref('');
const uploadBusy = ref(false);
const fileInput = ref(null);

const upload = reactive({
  platform: '',
  channel: 'stable',
  version: '',
  mandatory: '0',
  notes: '',
  file: null,
});

const current = computed(() => currentReleaseApp());
const currentSlug = computed(() => currentReleaseSlug());
const platformSuggestions = computed(() => {
  const values = [...(current.value?.platforms || []), ...PLATFORM_OPTIONS];
  return [...new Set(values.filter(Boolean))];
});

function setAppMessage(text, kind = '') {
  appMessage.value = text;
  appMessageKind.value = kind;
}

function setUploadMessage(text, kind = '') {
  uploadMessage.value = text;
  uploadMessageKind.value = kind;
}

function setReleaseMessage(text, kind = '') {
  releaseMessage.value = text;
  releaseMessageKind.value = kind;
}

watch(() => current.value?.slug, () => {
  const fallback = current.value?.default_platform || current.value?.platforms?.[0] || 'windows';
  if (!upload.platform) upload.platform = fallback;
}, { immediate: true });

watch(() => current.value?.slug, () => {
  upload.platform = current.value?.default_platform || current.value?.platforms?.[0] || 'windows';
});

async function ensureLoaded() {
  if (!state.releaseApps.length) {
    try {
      await loadReleaseApps();
    } catch (error) {
      if (!error.unauthorized) setAppMessage(error.message, 'bad');
    }
  }
}

async function chooseApp(slug) {
  setAppMessage('');
  setUploadMessage('');
  setReleaseMessage('');
  try {
    await selectReleaseApp(slug);
  } catch (error) {
    if (!error.unauthorized) setReleaseMessage(error.message, 'bad');
  }
}

async function createApp() {
  const name = newAppName.value.trim();
  if (!name) return setAppMessage('先填新增应用名称', 'bad');
  try {
    const created = await api('/admin/release-apps', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, slug: newAppSlug.value.trim() }),
    });
    newAppName.value = '';
    newAppSlug.value = '';
    state.selectedReleaseApp = created.slug;
    localStorage.setItem('airhand.admin.releaseApp', created.slug);
    setAppMessage(`已新增发布应用 ${created.name}（${created.slug}）`, 'good');
    await loadReleaseApps();
  } catch (error) {
    if (!error.unauthorized) setAppMessage(error.message, 'bad');
  }
}

async function deleteApp() {
  const app = current.value;
  if (!app || app.is_builtin) return;
  if (!window.confirm(`删除发布应用「${app.name}」（${app.slug}）？\n它的所有版本、文件、更新策略和发布上传凭证都会一起删掉。`)) return;
  try {
    await api(`/admin/release-apps/${app.id}`, { method: 'DELETE' });
    state.selectedReleaseApp = 'airhand';
    localStorage.setItem('airhand.admin.releaseApp', 'airhand');
    setAppMessage(`已删除发布应用 ${app.name}`, 'good');
    await loadReleaseApps();
  } catch (error) {
    if (!error.unauthorized) setAppMessage(error.message, 'bad');
  }
}

function onFileChange(event) {
  upload.file = event.target.files?.[0] || null;
}

async function uploadRelease() {
  if (!upload.file) return setUploadMessage('先选一个安装包', 'bad');
  if (!upload.platform.trim()) return setUploadMessage('平台不能为空', 'bad');
  if (!upload.version.trim()) return setUploadMessage('版本号不能为空', 'bad');
  const fd = new FormData();
  fd.append('app', currentSlug.value);
  fd.append('platform', upload.platform.trim());
  fd.append('channel', upload.channel);
  fd.append('version', upload.version.trim());
  fd.append('notes', upload.notes);
  fd.append('mandatory', upload.mandatory);
  fd.append('file', upload.file);

  uploadBusy.value = true;
  setUploadMessage('上传中…（大包要一会儿，别关页面）');
  try {
    const row = await api('/admin/releases', { method: 'POST', body: fd });
    setUploadMessage(
      `已上传 ${row.app_name} 的 ${platformLabel(row.platform)} ${row.version}，记得点「发布」`,
      'good',
    );
    upload.version = '';
    upload.notes = '';
    upload.file = null;
    if (fileInput.value) fileInput.value.value = '';
    await loadReleaseApps();
  } catch (error) {
    if (!error.unauthorized) setUploadMessage(error.message, 'bad');
  } finally {
    uploadBusy.value = false;
  }
}

async function togglePublish(row) {
  try {
    await api(`/admin/releases/${row.id}/publish?app=${encodeURIComponent(currentSlug.value)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ published: !row.published }),
    });
    await loadReleaseApps();
  } catch (error) {
    if (!error.unauthorized) setReleaseMessage(error.message, 'bad');
  }
}

async function deleteRelease(row) {
  if (!window.confirm(`删除 ${row.app_name} 的 ${platformLabel(row.platform)} ${row.version} 安装包？文件也会一起删掉。`)) return;
  try {
    await api(`/admin/releases/${row.id}?app=${encodeURIComponent(currentSlug.value)}`, { method: 'DELETE' });
    await loadReleaseApps();
  } catch (error) {
    if (!error.unauthorized) setReleaseMessage(error.message, 'bad');
  }
}

onMounted(ensureLoaded);
</script>

<template>
  <section>
    <div class="card">
      <div class="section-head">
        <h2>发布应用</h2>
        <span class="hint">各应用的版本、通道、更新策略和上传凭证互相隔离</span>
      </div>
      <div class="grid" style="align-items: end">
        <div>
          <label>新增应用名称</label>
          <input v-model="newAppName" type="text" placeholder="例如 MyTool" />
        </div>
        <div>
          <label>标识 slug（可选）</label>
          <input v-model="newAppSlug" type="text" placeholder="留空自动生成" />
        </div>
        <div class="row">
          <button class="primary" @click="createApp">
            <Plus :size="15" />
            新增应用
          </button>
          <button class="danger" :disabled="!current || current.is_builtin" @click="deleteApp">
            <Trash2 :size="15" />
            删除当前应用
          </button>
        </div>
      </div>
      <p class="msg" :class="appMessageKind">{{ appMessage }}</p>

      <div style="margin-top: 12px">
        <label>发布应用（点击切换）</label>
        <AppTabs :apps="state.releaseApps" :selected="currentSlug" @select="chooseApp" />
      </div>
      <div v-if="current" class="hint" style="margin-top: 10px; line-height: 1.7">
        <div v-if="current.summary">{{ current.summary }}</div>
        <div>
          <template v-if="current.bundle_id">Bundle ID: {{ current.bundle_id }} · </template>
          <template v-if="current.version_hint">建议版本: {{ current.version_hint }} · </template>
          平台: {{ current.platforms.map((item) => platformLabel(item)).join(' / ') }}
        </div>
      </div>
    </div>

    <div class="card">
      <div class="section-head">
        <h2>上传新版本</h2>
        <span class="hint">
          {{ current ? `${current.name}（${current.slug}）` : '' }} 上传后是「未发布」，确认无误再点发布
        </span>
      </div>
      <div class="grid">
        <div>
          <label>平台（可选择或填写任意平台标识）</label>
          <input
            v-model="upload.platform"
            type="text"
            list="airhand-release-platforms"
            placeholder="windows / macos / android / custom-os"
          />
          <datalist id="airhand-release-platforms">
            <option v-for="item in platformSuggestions" :key="item" :value="item"></option>
          </datalist>
        </div>
        <div>
          <label>通道</label>
          <select v-model="upload.channel">
            <option value="stable">正式版</option>
            <option value="beta">测试版</option>
          </select>
        </div>
        <div>
          <label>版本号（X.Y.Z 或 X.Y.Z-rc.N）</label>
          <input v-model="upload.version" type="text" :placeholder="current?.version_hint || '0.4.6'" />
        </div>
        <div>
          <label>强制更新</label>
          <select v-model="upload.mandatory">
            <option value="0">否（用户可跳过）</option>
            <option value="1">是</option>
          </select>
        </div>
        <div class="field-wide">
          <label>更新说明（纯文本，客户端原样显示）</label>
          <textarea v-model="upload.notes" placeholder="这一版改了什么"></textarea>
        </div>
        <div class="field-wide">
          <label>安装包</label>
          <input ref="fileInput" type="file" @change="onFileChange" />
        </div>
      </div>
      <div class="row" style="margin-top: 12px">
        <button class="primary" :disabled="uploadBusy" @click="uploadRelease">
          <Upload :size="15" />
          {{ uploadBusy ? '上传中…' : '上传' }}
        </button>
        <span class="msg" :class="uploadMessageKind" style="margin: 0">{{ uploadMessage }}</span>
      </div>
    </div>

    <div class="card">
      <div class="section-head">
        <h2>已上传的版本 <span class="hint">{{ current?.name || '' }}</span></h2>
        <button title="刷新版本列表" @click="loadReleaseApps">
          <RefreshCw :size="15" />
          刷新
        </button>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>平台</th>
              <th>通道</th>
              <th>版本</th>
              <th>大小</th>
              <th>说明</th>
              <th>状态</th>
              <th style="width: 170px">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!state.releases.length">
              <td colspan="7" class="empty">{{ current?.name || '这个应用' }} 还没有上传过版本</td>
            </tr>
            <tr v-for="row in state.releases" :key="row.id">
              <td><span class="pill">{{ platformLabel(row.platform) }}</span></td>
              <td>{{ row.channel === 'stable' ? '正式版' : '测试版' }}</td>
              <td>
                {{ row.version }}<br />
                <code>build {{ row.build }}</code>
              </td>
              <td>{{ formatSize(row.size) }}</td>
              <td class="notes">{{ row.notes || '—' }}</td>
              <td>
                <span class="pill" :class="{ on: row.published }">{{ row.published ? '已发布' : '未发布' }}</span>
              </td>
              <td class="ops">
                <a
                  v-if="row.published"
                  class="button"
                  :href="row.path"
                  :download="row.filename"
                  title="下载安装包"
                >
                  <Download :size="14" />
                  下载
                </a>
                <button :title="row.published ? '撤回版本' : '发布版本'" @click="togglePublish(row)">
                  <component :is="row.published ? X : Check" :size="14" />
                  {{ row.published ? '撤回' : '发布' }}
                </button>
                <button class="danger" title="删除版本" @click="deleteRelease(row)">
                  <Trash2 :size="14" />
                  删除
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="msg" :class="releaseMessageKind">{{ releaseMessage }}</p>
    </div>

    <UploadTokensPanel scope="release" :app-slug="currentSlug" />
  </section>
</template>
