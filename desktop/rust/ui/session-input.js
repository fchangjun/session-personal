// Shared local syntax check. Passing it says nothing about authentication.
export function inspectSessionInput(input) {
  if (typeof input !== 'string' || !input.trim()) {
    return { error: { code: 'TOKEN_REQUIRED', message: '请粘贴 sessionToken 或完整会话 JSON。' } };
  }
  let token = input.trim();
  let data;
  if (token.startsWith('{')) {
    try { data = JSON.parse(token); } catch {
      return { error: { code: 'INVALID_JSON', message: 'JSON 格式不正确，请复制完整内容。' } };
    }
    token = data.sessionToken ?? data.session_token;
    if (!token && data.accessToken) {
      return { error: { code: 'ACCESS_TOKEN_ONLY', message: '这份 JSON 只有 accessToken，请重新复制包含 sessionToken 的完整内容。' } };
    }
  }
  if (typeof token !== 'string' || !token) {
    return { error: { code: 'INVALID_TOKEN', message: '会话 JSON 中缺少有效的 sessionToken 字段。' } };
  }
  if (token.length > 65536) {
    return { error: { code: 'INVALID_TOKEN', message: 'sessionToken 过长，请检查是否重复粘贴。' } };
  }
  if (/\s/.test(token)) {
    return { error: { code: 'INVALID_TOKEN', message: 'sessionToken 中含有空格或换行，请检查复制范围。' } };
  }
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(token)) {
    return { error: { code: 'INVALID_TOKEN', message: 'sessionToken 中含有不支持的字符，请检查引号或多余的标点。' } };
  }
  return { token, data };
}
