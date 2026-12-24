const DEFAULT_PLATFORMS = ['windows', 'macos', 'linux', 'android', 'ios'];

/** 平台标识：小写字母、数字、- 和 _，最长 32 个字符。 */
function normalizePlatform(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(value)) return '';
  return value;
}

module.exports = { DEFAULT_PLATFORMS, normalizePlatform };
