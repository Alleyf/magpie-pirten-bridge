// Manual sign-in and local credential vault.
// API keys are NEVER embedded in source, config.json, logs, health, or responses.
// Windows: DPAPI (user-account bound) via PowerShell with stdin-only key transfer.
// macOS/Linux: 0600 user-private JSON file.
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { paths, readJson, writeJsonAtomic, IS_WIN } from './config.mjs';

const DPAPI_ENC = `$ErrorActionPreference='Stop'; $b=[Console]::In.ReadToEnd().Trim(); $s=ConvertTo-SecureString $b -AsPlainText -Force; ConvertFrom-SecureString $s`;
const DPAPI_DEC = `$ErrorActionPreference='Stop'; $c=[Console]::In.ReadToEnd().Trim(); $s=ConvertTo-SecureString $c; [System.Net.NetworkCredential]::new('', $s).Password`;

function dpapi(action, payload) {
  if (!IS_WIN) return null;
  try {
    const r = Bun.spawnSync(['powershell', '-NoProfile', '-NonInteractive', '-Command', action === 'enc' ? DPAPI_ENC : DPAPI_DEC], {
      stdin: Buffer.from(payload, 'utf8'),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (r.exitCode !== 0) return null;
    return new TextDecoder().decode(r.stdout).trim();
  } catch {
    return null;
  }
}

export function maskKey(key) {
  const k = String(key || '');
  if (k.length <= 8) return '…';
  return `${k.slice(0, 3)}…${k.slice(-4)}`;
}

export function redact(text, key) {
  let out = String(text ?? '');
  if (key && typeof key === 'string' && key.length >= 8) out = out.split(key).join('<REDACTED>');
  if (process.env.PIRTEN_API_KEY) out = out.split(process.env.PIRTEN_API_KEY).join('<REDACTED>');
  return out;
}

export async function verifyApiKey(apiKey, baseUrl, fetcher = fetch) {
  if (typeof apiKey !== 'string' || apiKey.trim().length < 16) {
    throw new Error('API Key 格式不正确（长度至少 16 位），请从 Pirten 控制台复制完整密钥。');
  }
  if (/\s/.test(apiKey.trim())) throw new Error('API Key 不能包含空白字符。');
  const url = `${String(baseUrl).replace(/\/+$/, '')}/models`;
  let res;
  try {
    res = await fetcher(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey.trim()}`, accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });
  } catch (e) {
    throw new Error(`无法连接 Pirten API (${url})：${redact(String(e?.message || e), apiKey)}`);
  }
  if (res.status === 401 || res.status === 403) {
    const err = new Error('API Key 校验失败：Pirten 拒绝了此密钥（401/403）。请重新登录并确认密钥有效。');
    err.status = 401;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`Pirten API 校验返回 HTTP ${res.status}，请检查 API 地址是否正确。`);
    err.status = 502;
    throw err;
  }
  let data;
  try { data = await res.json(); } catch { throw new Error('Pirten API 返回的不是合法 JSON。'); }
  const models = Array.isArray(data?.data) ? data.data.map((m) => m?.id).filter(Boolean) : [];
  if (!models.length) throw new Error('Pirten API 未返回可用模型，请确认账号已开通。');
  return { apiKey: apiKey.trim(), baseUrl: String(baseUrl).replace(/\/+$/, ''), models };
}

export function login({ apiKey, baseUrl, model, fetcher = fetch, dpapiImpl = dpapi }) {
  return verifyApiKey(apiKey, baseUrl, fetcher).then((verified) => {
    const plain = verified.apiKey;
    const wrapped = dpapiImpl('enc', Buffer.from(plain, 'utf8').toString('base64'));
    const record = {
      version: 1,
      encryption: wrapped ? 'dpapi' : 'private-file',
      secret: wrapped || plain,
      keyHint: maskKey(plain),
      baseUrl: verified.baseUrl,
      model: String(model || ''),
      models: verified.models,
      loggedInAt: new Date().toISOString(),
    };
    writeJsonAtomic(paths().credentials, record, { privateMode: true });
    return {
      authenticated: true,
      keyHint: record.keyHint,
      encryption: record.encryption,
      baseUrl: record.baseUrl,
      model: record.model,
      models: record.models,
      loggedInAt: record.loggedInAt,
    };
  });
}

export function loadCredential({ dpapiImpl = dpapi } = {}) {
  const file = paths().credentials;
  if (!existsSync(file)) return null;
  const rec = readJson(file, null);
  if (!rec || typeof rec.secret !== 'string' || !rec.secret) return null;
  let apiKey = rec.secret;
  if (rec.encryption === 'dpapi') {
    const b64 = dpapiImpl('dec', rec.secret);
    if (!b64) return null; // wrong Windows user / machine: fail closed, ask to sign in again
    try { apiKey = Buffer.from(b64, 'base64').toString('utf8'); } catch { return null; }
  }
  if (apiKey.trim().length < 16) return null;
  return {
    apiKey: apiKey.trim(),
    keyHint: rec.keyHint || maskKey(apiKey),
    encryption: rec.encryption || 'private-file',
    baseUrl: rec.baseUrl || '',
    model: rec.model || '',
    models: Array.isArray(rec.models) ? rec.models : [],
    loggedInAt: rec.loggedInAt || '',
  };
}

export function logout() {
  const file = paths().credentials;
  if (existsSync(file)) unlinkSync(file);
  return { authenticated: false };
}

export function authStatus(cfg, { dpapiImpl = dpapi } = {}) {
  const cred = loadCredential({ dpapiImpl });
  const envAvailable = !!process.env.PIRTEN_API_KEY && process.env.PIRTEN_API_KEY.trim().length >= 16;
  return {
    authenticated: !!cred || envAvailable,
    source: cred ? 'manual-login' : envAvailable ? 'environment' : 'none',
    keyHint: cred ? cred.keyHint : envAvailable ? maskKey(process.env.PIRTEN_API_KEY) : '',
    encryption: cred ? cred.encryption : '',
    models: cred?.models || [],
    loggedInAt: cred?.loggedInAt || '',
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    signInRequired: !cred && !envAvailable,
  };
}

export function resolveApiKey(cfg, { dpapiImpl = dpapi } = {}) {
  const cred = loadCredential({ dpapiImpl });
  if (cred) return { apiKey: cred.apiKey, source: 'manual-login', keyHint: cred.keyHint };
  if (process.env.PIRTEN_API_KEY && process.env.PIRTEN_API_KEY.trim().length >= 16) {
    return { apiKey: process.env.PIRTEN_API_KEY.trim(), source: 'environment', keyHint: maskKey(process.env.PIRTEN_API_KEY) };
  }
  return null;
}

export function signInError() {
  const err = new Error('尚未登录 Pirten 账号：请先打开插件页面完成人工登录（粘贴 API Key 并验证），再发起对话。');
  err.status = 401;
  err.code = 'sign_in_required';
  return err;
}
