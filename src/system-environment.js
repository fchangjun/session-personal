import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { normalizeEnvironment } from './browser-config.js';
import { AppError } from './errors.js';

const execute = promisify(execFile);

export async function systemEnvironment(environment) {
  const local = Intl.DateTimeFormat().resolvedOptions();
  let locale = local.locale;
  if (process.platform === 'darwin') {
    try {
      // Node's locale can follow the shell instead of macOS's preferred language.
      const { stdout } = await execute('/usr/bin/defaults', ['read', '-g', 'AppleLanguages'], { timeout: 3000, maxBuffer: 8192 });
      locale = stdout.match(/([a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*)/)?.[1] || locale;
    } catch { /* Use the runtime's system locale when the preference is absent. */ }
  }
  try {
    const tag = new Intl.Locale(locale).maximize();
    locale = `${tag.language}-${tag.region}`;
    return normalizeEnvironment({ ...environment, locale, timezoneId: local.timeZone || 'UTC' });
  } catch {
    throw new AppError('SYSTEM_ENVIRONMENT_FAILED', '无法使用本机语言和时区，请检查系统设置后重试。');
  }
}
