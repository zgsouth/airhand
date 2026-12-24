<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import {
  Copy,
  ExternalLink,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-vue-next';
import UploadTokensPanel from './UploadTokensPanel.vue';
import { api, loadApps, state } from '../store';
import {
  copyText,
  formatSize,
  formatTime,
} from '../utils';

const form = reactive({
  name: '',
  slug: '',
  version: '',
  homepage: '',
  summary: '',
  description: '',
  notes: '',
  file: null,
});
const fileInput = ref(null);
const busy = ref(false);
const uploadMessage = ref('');
const uploadMessageKind = ref('');
const appMessage = ref('');
const appMessageKind = ref('');

const currentApp = computed(() => (
  state.apps.find((app) => app.id === state.selectedAppId) || state.apps[0] || null
));

function setUploadMessage(text, kind = '') {
  uploadMessage.value = text;
  uploadMessageKind.value = kind;
}

function setAppMessage(text, kind = '') {
  appMessage.value = text;
  appMessageKind.value = kind;
}

function pageUrl(app) {
  return app?.page_url || `${window.location.origin}${app?.page_path || ''}`;
}

function downloadUrl(app) {
  return app?.download_url || '';
}

function fileUrl(app, file) {
  return file?.download_url || `${window.location.origin}${file?.download_path || ''}`;
}

function versionLabel(file) {
  return file.version ? `v${file.version}` : '未标版本';
}

async function refresh() {
  try {
    await loadApps();
    setAppMessage('');
  } catch (error) {
    if (!error.unauthorized) setAppMessage(error.message, 'bad');
  }
}

async function copy(value, label) {
  if (!value) return setAppMessage(`还没有${label}`, 'bad');
  try {
    await copyText(value);
    setAppMessage(`已复制${label}`, 'good');
  } catch (error) {
    setAppMessage(error.message, 'bad');
  }
}

function onFileChange(event) {
  form.file = event.target.files?.[0] || null;
}

async function uploadApp() {
  if (!form.file) return setUploadMessage('先选一个安装包', 'bad');
  if (!form.name.trim()) return setUploadMessage('填一下软件名称', 'bad');
  const fd = new FormData();
  fd.append('name', form.name.trim());
  fd.append('slug', form.slug.trim());
  fd.append('version', form.version.trim());
  fd.append('homepage', form.homepage.trim());
  fd.append('summary', form.summary.trim());
  fd.append('description', form.description);
  fd.append('notes', form.notes);
  fd.append('file', form.file);

  busy.value = true;
  setUploadMessage('上传中…（大包要一会儿，别关页面）');
  try {
    const result = await api('/admin/apps', { method: 'POST', body: fd });
    const link = pageUrl(result);
    setUploadMessage(
      `已上传 ${result.name}${result.latest?.version ? ` v${result.latest.version}` : ''}，下载页：${link}`,
      'good',
    );
    form.name = '';
    form.slug = '';
    form.version = '';
    form.homepage = '';
    form.summary = '';
    form.description = '';
    form.notes = '';
    form.file = null;
    if (fileInput.value) fileInput.value.value = '';
    state.selectedAppId = result.id;
    await loadApps();
  } catch (error) {
    if (!error.unauthorized) setUploadMessage(error.message, 'bad');
  } finally {
    busy.value = false;
  }
}

async function removeApp(app) {
  if (!window.confirm(`删除软件「${app.name}」？所有版本的安装包和文件都会一起删掉。`)) return;
  try {
    await api(`/admin/apps/${app.id}`, { method: 'DELETE' });
    state.selectedAppId = null;
    setAppMessage('已删除软件', 'good');
    await loadApps();
  } catch (error) {
    if (!error.unauthorized) setAppMessage(error.message, 'bad');
  }
}

async function removeFile(app, file) {
  if (!window.confirm(`删除 ${app.name} ${file.version ? `v${file.version}` : ''} 的安装包？文件会一起删掉。`)) return;
  try {
    await api(`/admin/apps/${app.id}/files/${file.id}`, { method: 'DELETE' });
    setAppMessage('已删除该版本', 'good');
    await loadApps();
  } catch (error) {
    if (!error.unauthorized) setAppMessage(error.message, 'bad');
  }
}

onMounted(() => {
  if (!state.apps.length) void refresh();
});
</script>

<template>
  <section>
    <div class="card">
      <div class="section-head">
        <h2>上传自研软件</h2>
        <span class="hint">相同标识会更新简介并追加版本；同版本号重传替换旧文件</span>
      </div>
      <div class="grid">
        <div>
          <label>软件名称</label>
          <input v-model="form.name" type="text" placeholder="例如 MyTool" />
        </div>
        <div>
          <label>标识 slug（可选）</label>
          <input v-model="form.slug" type="text" placeholder="留空自动生成" />
        </div>
        <div>
          <label>版本号（可选）</label>
          <input v-model="form.version" type="text" placeholder="1.0.0" />
        </div>
        <div>
          <label>官网（可选）</label>
          <input v-model="form.homepage" type="text" placeholder="https://..." />
        </div>
        <div class="field-wide">
          <label>一句话简介</label>
          <input v-model="form.summary" type="text" placeholder="显示在标题下方" />
        </div>
        <div class="field-wide">
          <label>详细介绍（Markdown，图片可用 base64）</label>
          <textarea
            v-model="form.description"
            style="min-height: 130px"
            placeholder="## 功能&#10;- 自动上传&#10;- Markdown 支持标题、列表、代码块、表格和 base64 图片"
          ></textarea>
        </div>
        <div class="field-wide">
          <label>这个版本的说明（可选）</label>
          <textarea
            v-model="form.notes"
            style="min-height: 58px"
            placeholder="这一版改了什么"
          ></textarea>
        </div>
        <div class="field-wide">
          <label>安装包（.dmg / .zip / .pkg 都行）</label>
          <input ref="fileInput" type="file" @change="onFileChange" />
        </div>
      </div>
      <div class="row" style="margin-top: 12px">
        <button class="primary" :disabled="busy" @click="uploadApp">
          <Upload :size="15" />
          {{ busy ? '上传中…' : '上传并生成下载链接' }}
        </button>
        <span class="msg" :class="uploadMessageKind" style="margin: 0">{{ uploadMessage }}</span>
      </div>
    </div>

    <div class="card">
      <div class="section-head">
        <h2>已上传的软件</h2>
        <button title="刷新软件列表" @click="refresh">
          <RefreshCw :size="15" />
          刷新
        </button>
      </div>

      <div v-if="state.apps.length" class="app-tabs">
        <button
          v-for="app in state.apps"
          :key="app.id"
          type="button"
          :class="{ on: app.id === currentApp?.id }"
          @click="state.selectedAppId = app.id"
        >
          {{ app.name }}
          <span class="ver">
            {{ app.latest?.version ? `v${app.latest.version}` : app.latest ? '未标版本' : '无安装包' }}
          </span>
        </button>
      </div>

      <div v-if="!currentApp" class="empty">还没有上传过软件</div>
      <article v-else class="app-card">
        <div class="app-head">
          <div>
            <div class="app-title">
              {{ currentApp.name }}
              <span class="slug">/{{ currentApp.slug }}</span>
              <span v-if="currentApp.latest?.version" class="pill on">
                v{{ currentApp.latest.version }}
              </span>
            </div>
            <div v-if="currentApp.summary" class="app-summary">{{ currentApp.summary }}</div>
          </div>
          <div class="app-ops">
            <button title="复制下载页链接" @click="copy(pageUrl(currentApp), '下载页链接')">
              <Copy :size="14" />
              下载页
            </button>
            <button
              :disabled="!downloadUrl(currentApp)"
              title="复制最新版下载直链"
              @click="copy(downloadUrl(currentApp), '下载直链')"
            >
              <Copy :size="14" />
              直链
            </button>
            <button class="danger" title="删除软件" @click="removeApp(currentApp)">
              <Trash2 :size="14" />
              删除软件
            </button>
          </div>
        </div>

        <div
          v-if="currentApp.description"
          class="app-desc md"
          v-html="currentApp.description_html"
        ></div>

        <div class="app-meta">
          下载页：
          <a :href="currentApp.page_path" target="_blank" rel="noopener">{{ pageUrl(currentApp) }}</a>
        </div>
        <div v-if="currentApp.homepage" class="app-meta">
          官网：
          <a :href="currentApp.homepage" target="_blank" rel="noopener">{{ currentApp.homepage }}</a>
        </div>

        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>版本</th>
                <th>文件</th>
                <th>大小</th>
                <th>上传时间</th>
                <th>下载</th>
                <th style="width: 250px"></th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!currentApp.files?.length">
                <td colspan="6" class="empty" style="padding: 16px 0">还没有安装包</td>
              </tr>
              <tr v-for="file in currentApp.files" :key="file.id">
                <td>
                  {{ versionLabel(file) }}
                  <div v-if="file.notes" class="app-file-notes">{{ file.notes }}</div>
                </td>
                <td :title="file.filename">{{ file.filename }}</td>
                <td>{{ formatSize(file.size) }}</td>
                <td class="dev-time">{{ formatTime(file.created_at) }}</td>
                <td>{{ file.downloads || 0 }}</td>
                <td class="ops">
                  <button title="复制直链" @click="copy(fileUrl(currentApp, file), '下载直链')">
                    <Copy :size="14" />
                    直链
                  </button>
                  <a
                    class="button"
                    :href="file.download_path"
                    target="_blank"
                    rel="noopener"
                    title="打开下载链接"
                  >
                    <ExternalLink :size="14" />
                    打开
                  </a>
                  <button class="danger" title="删除版本" @click="removeFile(currentApp, file)">
                    <Trash2 :size="14" />
                    删除
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </article>

      <p class="msg" :class="appMessageKind">{{ appMessage }}</p>
    </div>

    <UploadTokensPanel scope="apps" />
  </section>
</template>
