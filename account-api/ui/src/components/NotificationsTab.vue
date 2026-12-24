<script setup>
import { computed, onMounted, ref } from 'vue';
import { Bell, RefreshCw, Send, Trash2 } from 'lucide-vue-next';
import { api, loadNotifications, state } from '../store';
import { formatCode, formatDateTime, isDesktopDevice } from '../utils';

const title = ref('');
const body = ref('');
const targetMode = ref('all');
const ttl = ref(604800);
const selectedTargets = ref([]);
const busy = ref(false);
const message = ref('');
const messageKind = ref('');

const desktopDevices = computed(() => state.devices.filter(isDesktopDevice));

function setMessage(text, kind = '') {
  message.value = text;
  messageKind.value = kind;
}

function noticeStatus(row) {
  if (row.total > 0 && row.acked >= row.total) return { label: '全部确认', kind: 'on' };
  if (row.total > 0 && row.delivered >= row.total) return { label: '已送达', kind: 'on' };
  if (row.delivered > 0) return { label: `部分送达 ${row.delivered}/${row.total}`, kind: '' };
  if (row.expires_at <= Date.now()) return { label: '已过期', kind: '' };
  return { label: '待接收', kind: 'warn' };
}

async function refresh() {
  try {
    await loadNotifications();
    setMessage('');
  } catch (error) {
    if (!error.unauthorized) setMessage(error.message, 'bad');
  }
}

async function sendNotification() {
  const heading = title.value.trim();
  const content = body.value.trim();
  if (!heading || !content) return setMessage('标题和正文都要填', 'bad');
  if (!desktopDevices.value.length) return setMessage('还没有登记过桌面设备', 'bad');
  if (targetMode.value === 'selected' && !selectedTargets.value.length) {
    return setMessage('至少选择一台桌面设备', 'bad');
  }
  const payload = {
    title: heading,
    body: content,
    expires_in_seconds: Number(ttl.value),
  };
  if (targetMode.value === 'selected') payload.device_uuids = selectedTargets.value;

  busy.value = true;
  setMessage('下发中…');
  try {
    const result = await api('/admin/notifications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    setMessage(`已加入 ${result.deliveries} 台设备的接收队列`, 'good');
    title.value = '';
    body.value = '';
    selectedTargets.value = [];
    await loadNotifications();
  } catch (error) {
    if (!error.unauthorized) setMessage(error.message, 'bad');
  } finally {
    busy.value = false;
  }
}

async function removeNotification(row) {
  if (!window.confirm(`删除通知「${row.title}」？尚未接收的设备也不会再收到。`)) return;
  try {
    await api(`/admin/notifications/${row.id}`, { method: 'DELETE' });
    setMessage('已删除通知', 'good');
    await loadNotifications();
  } catch (error) {
    if (!error.unauthorized) setMessage(error.message, 'bad');
  }
}

const osLabel = (os) => ({ windows: 'Windows', macos: 'macOS', linux: 'Linux' }[os] || '桌面端');

onMounted(refresh);
</script>

<template>
  <section>
    <div class="card">
      <div class="section-head">
        <h2><Bell :size="17" />下发桌面通知</h2>
        <span class="hint">客户端常驻后台约 20 秒内收到；点击通知只回传确认，不打开主窗口</span>
      </div>

      <div class="grid">
        <div>
          <label>目标</label>
          <select v-model="targetMode">
            <option value="all">全部桌面设备</option>
            <option value="selected">指定设备</option>
          </select>
        </div>
        <div>
          <label>有效期</label>
          <select v-model.number="ttl">
            <option :value="3600">1 小时</option>
            <option :value="86400">24 小时</option>
            <option :value="604800">7 天</option>
            <option :value="2592000">30 天</option>
          </select>
        </div>
        <div class="field-wide">
          <label>标题（最多 80 字）</label>
          <input v-model="title" type="text" maxlength="80" placeholder="例如 系统维护提醒" />
        </div>
        <div class="field-wide">
          <label>正文（最多 1000 字）</label>
          <textarea v-model="body" maxlength="1000" placeholder="填写要展示在系统通知里的内容"></textarea>
        </div>
      </div>

      <div v-if="targetMode === 'selected'" style="margin-top: 12px">
        <label>选择桌面设备</label>
        <div v-if="desktopDevices.length" class="notice-targets">
          <label v-for="device in desktopDevices" :key="device.device_uuid" class="notice-target">
            <input v-model="selectedTargets" type="checkbox" :value="device.device_uuid" />
            <span>
              <span class="notice-target-name">
                {{ device.remark || device.device_name || '（未命名）' }}
              </span>
              <span class="notice-target-meta">
                {{ osLabel(device.os) }} · {{ formatCode(device.control_code) }}
              </span>
            </span>
          </label>
        </div>
        <div v-else class="empty">还没有登记过桌面设备</div>
      </div>

      <div class="row" style="margin-top: 14px">
        <button class="primary" :disabled="busy" @click="sendNotification">
          <Send :size="15" />
          {{ busy ? '下发中…' : '下发通知' }}
        </button>
        <span class="msg" :class="messageKind" style="margin: 0">{{ message }}</span>
      </div>
    </div>

    <div class="card">
      <div class="section-head">
        <h2>最近下发</h2>
        <button title="刷新通知" @click="refresh">
          <RefreshCw :size="15" />
          刷新
        </button>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>下发时间</th>
              <th>内容</th>
              <th>接收进度</th>
              <th>确认进度</th>
              <th>有效期至</th>
              <th style="width: 80px">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!state.notifications.length">
              <td colspan="6" class="empty">还没有下发过通知</td>
            </tr>
            <tr v-for="row in state.notifications" :key="row.id">
              <td class="dev-time">{{ formatDateTime(row.created_at) }}</td>
              <td class="notice-body">
                <strong>{{ row.title }}</strong>
                <div style="margin-top: 3px">{{ row.body }}</div>
              </td>
              <td>
                <span class="pill" :class="noticeStatus(row).kind">{{ noticeStatus(row).label }}</span>
              </td>
              <td>{{ row.acked }}/{{ row.total }}</td>
              <td class="dev-time">{{ formatDateTime(row.expires_at) }}</td>
              <td class="ops">
                <button class="link danger" title="删除通知" @click="removeNotification(row)">
                  <Trash2 :size="14" />
                  删除
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </section>
</template>
