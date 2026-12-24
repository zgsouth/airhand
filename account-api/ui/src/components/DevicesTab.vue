<script setup>
import { computed, onMounted, ref } from 'vue';
import { Check, Copy, Pencil, RefreshCw, Search, Trash2, X } from 'lucide-vue-next';
import { api, loadDevices, state } from '../store';
import { copyText, formatCode, formatTime } from '../utils';

const search = ref('');
const editingUuid = ref('');
const editValue = ref('');
const saving = ref(false);
const message = ref('');
const messageKind = ref('');

const visibleDevices = computed(() => {
  const query = search.value.trim().toLowerCase();
  if (!query) return state.devices;
  return state.devices.filter((device) => (
    String(device.device_name || '').toLowerCase().includes(query)
    || String(device.control_code || '').includes(query)
    || String(device.app_version || '').toLowerCase().includes(query)
  ));
});

function setMessage(text, kind = '') {
  message.value = text;
  messageKind.value = kind;
}

async function refresh() {
  try {
    await loadDevices();
    setMessage('');
  } catch (error) {
    if (!error.unauthorized) setMessage(error.message, 'bad');
  }
}

function beginRemark(device) {
  editingUuid.value = device.device_uuid;
  editValue.value = device.remark || '';
}

function cancelRemark() {
  editingUuid.value = '';
  editValue.value = '';
}

async function saveRemark(device) {
  if (saving.value) return;
  const next = editValue.value.trim().slice(0, 40);
  const current = String(device.remark || '');
  cancelRemark();
  if (next === current) return;
  saving.value = true;
  try {
    await api('/device/remark', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_uuid: device.device_uuid, remark: next }),
    });
    setMessage('备注已保存', 'good');
    await loadDevices();
  } catch (error) {
    if (!error.unauthorized) setMessage(error.message, 'bad');
  } finally {
    saving.value = false;
  }
}

async function copyCode(device) {
  try {
    await copyText(device.control_code);
    setMessage(`已复制 ${formatCode(device.control_code)}`, 'good');
  } catch {
    setMessage(`复制失败，请手动记录：${device.control_code}`, 'bad');
  }
}

async function removeDevice(device) {
  const name = device.device_name || formatCode(device.control_code);
  if (!window.confirm(`从账号里删掉「${name}」？\n那台电脑如果还活着，下一次登记会把它重新写回来。`)) return;
  try {
    await api(`/device?device_uuid=${encodeURIComponent(device.device_uuid)}`, { method: 'DELETE' });
    setMessage('设备已删除', 'good');
    await loadDevices();
  } catch (error) {
    if (!error.unauthorized) setMessage(error.message, 'bad');
  }
}

const osLabel = (os) => ({
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  android: 'Android',
  ios: 'iOS',
}[os] || '');

const appVersionLabel = (version) => {
  const value = String(version || '').trim();
  if (!value) return '未知';
  return /^v/i.test(value) ? value : `v${value}`;
};

onMounted(refresh);
</script>

<template>
  <section>
    <div class="row spread" style="margin-bottom: 10px">
      <div style="width: min(360px, 100%)">
        <input v-model="search" type="search" placeholder="按名字 / 控制码 / 版本筛选" />
      </div>
      <button title="刷新设备" @click="refresh">
        <RefreshCw :size="15" />
        刷新
      </button>
    </div>

    <div class="card">
      <div class="table-wrap">
        <table class="device-table">
          <thead>
            <tr>
              <th>设备</th>
              <th style="width: 160px">控制码</th>
              <th style="width: 110px">软件版本</th>
              <th style="width: 120px">最后登记</th>
              <th style="width: 130px"></th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!visibleDevices.length">
              <td colspan="5" class="empty">
                {{ state.devices.length ? '没有匹配的设备' : '还没有设备登记' }}
              </td>
            </tr>
            <tr v-for="device in visibleDevices" :key="device.device_uuid">
              <td>
                <span class="dev-name" :title="device.device_name || ''">
                  {{ device.device_name || '（未命名）' }}
                </span>
                <template v-if="editingUuid === device.device_uuid">
                  <input
                    v-model="editValue"
                    class="remark-edit"
                    maxlength="40"
                    placeholder="备注名"
                    autofocus
                    @keydown.enter.prevent="saveRemark(device)"
                    @keydown.esc.prevent="cancelRemark"
                    @blur="saveRemark(device)"
                  />
                  <button class="icon-btn" title="保存备注" aria-label="保存备注" @mousedown.prevent="saveRemark(device)">
                    <Check :size="13" />
                  </button>
                  <button class="icon-btn" title="取消" aria-label="取消" @mousedown.prevent="cancelRemark">
                    <X :size="13" />
                  </button>
                </template>
                <button
                  v-else
                  class="remark-chip"
                  :class="{ empty: !device.remark }"
                  :title="device.remark ? '点击修改备注' : '点击添加备注'"
                  @click="beginRemark(device)"
                >
                  <Pencil :size="11" />
                  <span style="margin-left: 4px">{{ device.remark || '添加备注' }}</span>
                </button>
                <span v-if="osLabel(device.os)" class="os-chip">{{ osLabel(device.os) }}</span>
              </td>
              <td><span class="dev-code">{{ formatCode(device.control_code) }}</span></td>
              <td>
                <span class="dev-version" :class="{ unknown: !device.app_version }">
                  {{ appVersionLabel(device.app_version) }}
                </span>
              </td>
              <td class="dev-time" :title="device.last_seen ? new Date(device.last_seen).toLocaleString() : ''">
                {{ formatTime(device.last_seen) }}
              </td>
              <td class="ops">
                <button title="复制控制码" @click="copyCode(device)">
                  <Copy :size="14" />
                  复制
                </button>
                <button class="danger" title="删除设备" @click="removeDevice(device)">
                  <Trash2 :size="14" />
                  删除
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="msg" :class="messageKind">{{ message }}</p>
    </div>

    <p class="hint" style="margin-top: 10px">
      列表来自客户端每 45 秒一次的登记，只说明「最近来过」，不代表此刻在线——关掉窗口的被控端照样连得上。
    </p>
  </section>
</template>
