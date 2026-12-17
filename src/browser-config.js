import { AppError } from './errors.js';

const fields = new Set(['engine', 'networkMode', 'regionMode', 'locale', 'timezoneId', 'width', 'height', 'blockWebRTC']);

function invalid(message) {
  throw new AppError('INVALID_ENVIRONMENT', message);
}

export function defaultEnvironment() {
  let timezoneId = 'UTC';
  try { timezoneId = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { /* Keep UTC if the system timezone is unavailable. */ }
  return { engine: 'chrome', networkMode: 'system', regionMode: 'system', locale: 'zh-CN', timezoneId, width: 1280, height: 800, blockWebRTC: true };
}

export function normalizeEnvironment(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))) {
    invalid('请填写有效的浏览器环境配置。');
  }
  if (Object.keys(input).some(key => !fields.has(key))) invalid('浏览器环境包含不支持的配置项。');
  const config = { ...defaultEnvironment(), ...input };
  if (config.engine !== 'chrome') invalid('请选择支持的浏览器内核。');
  if (!['proxy', 'system'].includes(config.networkMode)) invalid('请选择本机网络或已保存代理。');
  if (!['system', 'manual'].includes(config.regionMode)) invalid('请选择跟随本机或手动设置地区。');
  if (typeof config.locale !== 'string' || !config.locale.trim() || config.locale.length > 64) invalid('请填写有效的语言代码，例如 zh-CN 或 en-US。');
  try { config.locale = Intl.getCanonicalLocales(config.locale.trim())[0]; } catch { invalid('请填写有效的语言代码，例如 zh-CN 或 en-US。'); }
  if (typeof config.timezoneId !== 'string' || !config.timezoneId.trim() || config.timezoneId.length > 128) invalid('请填写有效的时区，例如 Asia/Shanghai。');
  try { config.timezoneId = new Intl.DateTimeFormat('en', { timeZone: config.timezoneId.trim() }).resolvedOptions().timeZone; } catch { invalid('请填写有效的时区，例如 Asia/Shanghai。'); }
  if (!Number.isSafeInteger(config.width) || config.width < 640 || config.width > 3840) invalid('窗口宽度必须是 640 至 3840 的整数。');
  if (!Number.isSafeInteger(config.height) || config.height < 480 || config.height > 2160) invalid('窗口高度必须是 480 至 2160 的整数。');
  if (typeof config.blockWebRTC !== 'boolean') invalid('WebRTC 设置必须为开启或关闭。');
  return config;
}
