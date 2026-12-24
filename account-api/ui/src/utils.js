export const PLATFORM_OPTIONS = ['windows', 'macos', 'linux', 'android', 'ios'];

export const PLATFORM_LABEL = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  android: 'Android',
  ios: 'iOS',
};

export const PLATFORM_UPLOAD_LABEL = {
  windows: 'Windows（.exe）',
  macos: 'macOS（.dmg）',
  linux: 'Linux',
  android: 'Android（.apk）',
  ios: 'iOS（.ipa）',
};

export function platformLabel(value, upload = false) {
  const key = String(value || '').toLowerCase();
  return (upload ? PLATFORM_UPLOAD_LABEL[key] : PLATFORM_LABEL[key]) || key || '未知平台';
}

export function formatCode(value) {
  const text = String(value || '').padStart(6, '0');
  return `${text.slice(0, 3)} ${text.slice(3)}`;
}

export function formatTime(ms) {
  if (!ms) return '—';
  const diff = Date.now() - Number(ms);
  if (diff < 90_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(Number(ms));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function formatDateTime(ms) {
  if (!ms) return '—';
  const d = new Date(Number(ms));
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function formatSize(bytes) {
  const n = Number(bytes || 0);
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

export function isDesktopDevice(device) {
  const os = String(device?.os || '').trim().toLowerCase();
  return os !== 'android' && os !== 'ios';
}

export async function copyText(text) {
  if (!text) throw new Error('没有可复制的内容');
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(String(text));
    return;
  }
  window.prompt('复制内容：', String(text));
}
