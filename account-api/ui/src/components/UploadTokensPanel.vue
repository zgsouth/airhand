<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import { Copy, KeyRound, Plus, Terminal, Trash2 } from 'lucide-vue-next';
import {
  api,
  loadAppTokens,
  loadReleaseTokens,
  state,
} from '../store';
import {
  PLATFORM_OPTIONS,
  copyText,
  formatDateTime,
  platformLabel,
} from '../utils';

const props = defineProps({
  scope: { type: String, required: true },
  appSlug: { type: String, default: 'airhand' },
});

const name = ref('');
const platform = ref('');
const days = ref(30);
const busy = ref(false);
const message = ref('');
const messageKind = ref('');
const preferredTokenId = ref(null);

const tokens = computed(() => state.tokens[props.scope] || []);
const isRelease = computed(() => props.scope === 'release');
const title = computed(() => (isRelease.value ? '上传凭证（当前应用的脚本发布用）' : '上传凭证（脚本上传软件用）'));
const endpointHint = computed(() => (
  isRelease.value
    ? '调用 POST /release/publish/<应用>/<平台> 必须绑定当前应用和平台的凭证'
    : '调用 POST /apps/upload 必须带软件上传凭证'
));
const exampleToken = computed(() => {
  const preferred = tokens.value.find((row) => row.id === preferredTokenId.value && !row.expired);
  return preferred || tokens.value.find((row) => !row.expired) || null;
});

const example = computed(() => {
  const raw = exampleToken.value?.token || '<上传凭证>';
  const origin = window.location.origin;
  if (isRelease.value) {
    const app = props.appSlug || 'airhand';
    const targetPlatform = exampleToken.value?.platform || '<平台>';
    return [
      '# 当前应用的脚本发布接口',
      `curl -X POST ${origin}/release/publish/${app}/${targetPlatform} \\`,
      `  -H "Authorization: Bearer ${raw}" \\`,
      `  -F file=@installer-1.0.0 \\`,
      '  -F version=1.0.0 \\',
      '  -F channel=stable \\',
      "  -F notes='这一版改了什么' \\",
      '  -F mandatory=0',
    ].join('\n');
  }
  return [
    `curl -X POST ${origin}/apps/upload \\`,
    `  -H "Authorization: Bearer ${raw}" \\`,
    '  -F file=@MyTool-1.0.0.dmg \\',
    "  -F name='MyTool' \\",
    '  -F slug=mytool \\',
    '  -F version=1.0.0 \\',
    "  -F homepage='https://example.com/mytool' \\",
    "  -F summary='一句话简介' \\",
    "  -F description='详细介绍' \\",
    "  -F notes='这个版本的说明'",
  ].join('\n');
});

function setMessage(text, kind = '') {
  message.value = text;
  messageKind.value = kind;
}

async function load() {
  try {
    if (isRelease.value) await loadReleaseTokens();
    else await loadAppTokens();
  } catch (error) {
    if (!error.unauthorized) setMessage(error.message, 'bad');
  }
}

async function createToken() {
  if (busy.value) return;
  if (isRelease.value && !platform.value.trim()) {
    setMessage('发布凭证必须指定平台', 'bad');
    return;
  }
  busy.value = true;
  setMessage('创建中…');
  try {
    const payload = {
      name: name.value.trim(),
      scope: props.scope,
      days: Number(days.value),
    };
    if (isRelease.value) {
      payload.app = props.appSlug;
      payload.platform = platform.value.trim();
    }
    const created = await api('/admin/upload-tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    preferredTokenId.value = created.id;
    name.value = '';
    platform.value = '';
    setMessage(
      `已创建「${created.name}」${created.platform ? `（${platformLabel(created.platform)}）` : ''}，点「复制」保存`,
      'good',
    );
    await load();
  } catch (error) {
    if (!error.unauthorized) setMessage(error.message, 'bad');
  } finally {
    busy.value = false;
  }
}

async function copyValue(text, label) {
  try {
    await copyText(text);
    setMessage(`已复制${label}`, 'good');
  } catch (error) {
    setMessage(error.message, 'bad');
  }
}

async function removeToken(token) {
  if (!window.confirm(`删除凭证「${token.name}」？用它的脚本会立刻上传失败。`)) return;
  try {
    await api(`/admin/upload-tokens/${token.id}`, { method: 'DELETE' });
    setMessage('已删除凭证', 'good');
    await load();
  } catch (error) {
    if (!error.unauthorized) setMessage(error.message, 'bad');
  }
}

watch(() => props.appSlug, () => {
  if (!isRelease.value) return;
  preferredTokenId.value = null;
  setMessage('');
  void load();
});

onMounted(load);
</script>

<template>
  <div class="card">
    <div class="section-head">
      <h2><KeyRound :size="16" />{{ title }}</h2>
      <span class="hint">{{ endpointHint }}</span>
    </div>

    <div class="grid" style="align-items: end">
      <div>
        <label>凭证名称（备注）</label>
        <input
          v-model="name"
          type="text"
          maxlength="60"
          :placeholder="isRelease ? '例如 发布脚本 / 我的 Mac' : '例如 上传脚本 / 打包机'"
        />
      </div>
      <div v-if="isRelease">
        <label>绑定平台</label>
        <input
          v-model="platform"
          type="text"
          list="airhand-platforms"
          placeholder="例如 windows / macos / custom-os"
        />
      </div>
      <div>
        <label>有效期</label>
        <select v-model.number="days">
          <option :value="1">1 天</option>
          <option :value="7">7 天</option>
          <option :value="30">30 天</option>
          <option :value="90">90 天</option>
          <option :value="365">365 天</option>
        </select>
      </div>
      <div>
        <button class="primary" :disabled="busy" @click="createToken">
          <Plus :size="15" />
          {{ busy ? '创建中…' : '创建凭证' }}
        </button>
      </div>
    </div>

    <datalist id="airhand-platforms">
      <option v-for="item in PLATFORM_OPTIONS" :key="item" :value="item"></option>
    </datalist>

    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>名称</th>
            <th v-if="isRelease">平台</th>
            <th>凭证</th>
            <th>有效期至</th>
            <th>最近使用</th>
            <th style="width: 210px">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!tokens.length">
            <td :colspan="isRelease ? 6 : 5" class="empty">
              还没有上传凭证；没有凭证调用上传接口会返回 401
            </td>
          </tr>
          <tr v-for="token in tokens" :key="token.id">
            <td>{{ token.name }}</td>
            <td v-if="isRelease">
              <span v-if="token.platform" class="pill">{{ platformLabel(token.platform) }}</span>
              <span v-else class="pill warn">全部平台（旧凭证）</span>
            </td>
            <td>
              <code class="token-code" :title="token.token">{{ token.token.slice(0, 14) }}…</code>
            </td>
            <td class="dev-time">
              {{ formatDateTime(token.expires_at) }}
              <span v-if="token.expired" class="pill warn" style="margin-left: 5px">已过期</span>
            </td>
            <td class="dev-time">
              {{ token.last_used_at ? `${formatDateTime(token.last_used_at)}（${token.used_count || 1} 次）` : '未使用' }}
            </td>
            <td class="ops">
              <button title="复制凭证" @click="copyValue(token.token, '凭证')">
                <Copy :size="14" />
                复制
              </button>
              <button title="复制使用示例" @click="copyValue(example, '使用示例')">
                <Terminal :size="14" />
                示例
              </button>
              <button class="danger" title="删除凭证" @click="removeToken(token)">
                <Trash2 :size="14" />
                删除
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <p class="msg" :class="messageKind">{{ message }}</p>
    <details :open="Boolean(preferredTokenId)">
      <summary class="token-summary">使用示例（当前凭证）</summary>
      <pre class="token-example">{{ example }}</pre>
    </details>
  </div>
</template>
