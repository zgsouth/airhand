import { reactive } from 'vue';

const TOKEN_KEY = 'airhand.admin.token';
const USER_KEY = 'airhand.admin.user';
const RELEASE_APP_KEY = 'airhand.admin.releaseApp';

export const state = reactive({
  token: localStorage.getItem(TOKEN_KEY) || '',
  username: localStorage.getItem(USER_KEY) || '',
  loginNote: '',
  dashboardError: '',
  tab: 'devices',
  devices: [],
  notifications: [],
  releaseApps: [],
  selectedReleaseApp: localStorage.getItem(RELEASE_APP_KEY) || 'airhand',
  releases: [],
  policies: [],
  tokens: { release: [], apps: [] },
  apps: [],
  selectedAppId: null,
});

function clearData() {
  state.devices = [];
  state.notifications = [];
  state.releaseApps = [];
  state.releases = [];
  state.policies = [];
  state.tokens = { release: [], apps: [] };
  state.apps = [];
  state.selectedAppId = null;
  state.tab = 'devices';
  state.selectedReleaseApp = 'airhand';
}

export function logout(note = '') {
  state.token = '';
  state.username = '';
  state.loginNote = note;
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  clearData();
}

export async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (state.token) headers.set('Authorization', `Bearer ${state.token}`);
  const response = await fetch(path, { ...options, headers });
  if (response.status === 401) {
    logout('登录已失效，请重新登录');
    const error = new Error('unauthorized');
    error.unauthorized = true;
    throw error;
  }
  const contentType = response.headers.get('content-type') || '';
  const body = contentType.includes('application/json')
    ? await response.json().catch(() => ({}))
    : await response.text();
  if (response.status === 403 && body?.error === 'admin token required') {
    logout('当前登录不是管理台凭证，请重新登录');
    const error = new Error('unauthorized');
    error.unauthorized = true;
    throw error;
  }
  if (!response.ok) throw new Error(body?.error || `HTTP ${response.status}`);
  return body;
}

export async function login(username, password) {
  const response = await fetch('/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password, scope: 'admin' }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body.error === 'invalid credentials' ? '用户名或密码不对' : (body.error || '登录失败'));
  }
  state.token = body.token;
  state.username = username;
  state.loginNote = '';
  state.dashboardError = '';
  localStorage.setItem(TOKEN_KEY, body.token);
  localStorage.setItem(USER_KEY, username);
  await refreshAll().catch((error) => {
    if (!error?.unauthorized) state.dashboardError = error.message;
  });
}

export function currentReleaseApp() {
  return state.releaseApps.find((app) => app.slug === state.selectedReleaseApp)
    || state.releaseApps.find((app) => app.slug === 'airhand')
    || state.releaseApps[0]
    || null;
}

export function currentReleaseSlug() {
  return currentReleaseApp()?.slug || 'airhand';
}

export async function loadDevices() {
  const rows = await api('/device/list');
  state.devices = Array.isArray(rows) ? rows : [];
}

export async function loadNotifications() {
  const rows = await api('/admin/notifications');
  state.notifications = Array.isArray(rows) ? rows : [];
}

export async function loadReleases() {
  const rows = await api(`/admin/releases?app=${encodeURIComponent(currentReleaseSlug())}`);
  state.releases = Array.isArray(rows) ? rows : [];
  const app = currentReleaseApp();
  if (app) {
    app.release_count = state.releases.length;
    app.published_count = state.releases.filter((release) => release.published).length;
  }
}

export async function loadPolicies() {
  const rows = await api(`/admin/policy?app=${encodeURIComponent(currentReleaseSlug())}`);
  state.policies = Array.isArray(rows) ? rows : [];
}

export async function loadReleaseTokens() {
  const query = new URLSearchParams({
    scope: 'release',
    app: currentReleaseSlug(),
  });
  const rows = await api(`/admin/upload-tokens?${query}`);
  state.tokens.release = Array.isArray(rows) ? rows : [];
}

export async function loadAppTokens() {
  const rows = await api('/admin/upload-tokens?scope=apps');
  state.tokens.apps = Array.isArray(rows) ? rows : [];
}

export async function loadApps() {
  const rows = await api('/admin/apps');
  state.apps = Array.isArray(rows) ? rows : [];
  if (!state.apps.some((app) => app.id === state.selectedAppId)) {
    state.selectedAppId = state.apps[0]?.id ?? null;
  }
}

export async function loadReleaseApps() {
  const rows = await api('/admin/release-apps');
  state.releaseApps = Array.isArray(rows) ? rows : [];
  if (!state.releaseApps.some((app) => app.slug === state.selectedReleaseApp)) {
    state.selectedReleaseApp = (
      state.releaseApps.find((app) => app.slug === 'airhand')
      || state.releaseApps[0]
    )?.slug || 'airhand';
  }
  await Promise.all([loadReleases(), loadPolicies(), loadReleaseTokens()]);
}

export async function selectReleaseApp(slug) {
  if (!state.releaseApps.some((app) => app.slug === slug)) return;
  state.selectedReleaseApp = slug;
  localStorage.setItem(RELEASE_APP_KEY, slug);
  await Promise.all([loadReleases(), loadPolicies(), loadReleaseTokens()]);
}

export async function refreshAll() {
  state.dashboardError = '';
  const jobs = [
    loadDevices(),
    loadNotifications(),
    loadReleaseApps(),
    loadApps(),
    loadAppTokens(),
  ];
  const results = await Promise.allSettled(jobs);
  const rejected = results.find((result) => result.status === 'rejected');
  if (rejected && !rejected.reason?.unauthorized) {
    state.dashboardError = rejected.reason.message || '刷新数据失败';
    throw rejected.reason;
  }
}
