// Cross-platform configuration and Codex CLI discovery.
// No machine-specific paths and no API keys are stored in source or config.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, isAbsolute } from 'node:path';

export const APP = 'magpie-pirten-bridge';
export const HOME = homedir();
export const IS_WIN = process.platform === 'win32';

export function dataDir() {
  const custom = process.env.MAGPIE_PIRTEN_BRIDGE_DATA;
  if (custom && String(custom).trim()) return resolve(String(custom).trim());
  return join(HOME, '.config', APP);
}

export function paths() {
  const dir = dataDir();
  mkdirSync(dir, { recursive: true });
  return {
    dir,
    config: join(dir, 'config.json'),
    credentials: join(dir, 'credentials.json'),
    sessions: join(dir, 'sessions.json'),
    quarantine: join(dir, 'quarantine.json'),
    log: join(dir, 'bridge.log'),
  };
}

export function readJson(file, fallback) {
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback;
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, obj, { privateMode = false } = {}) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  if (privateMode) {
    try { chmodSync(tmp, 0o600); } catch {}
  }
  renameSync(tmp, file);
  if (privateMode) {
    try { chmodSync(file, 0o600); } catch {}
  }
}

export const DEFAULT_BASE_URL = 'https://api.pirten.com/v1';
export const DEFAULT_MODEL = 'gpt-6.3-astra';
export const DEFAULT_PORT = 4399;

export function loadConfig() {
  const p = paths();
  const saved = readJson(p.config, {}) || {};
  const port = Number(saved.port ?? process.env.MAGPIE_PIRTEN_BRIDGE_PORT ?? DEFAULT_PORT);
  return {
    baseUrl: String(saved.baseUrl || process.env.PIRTEN_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    model: String(saved.model || process.env.PIRTEN_MODEL || DEFAULT_MODEL),
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT,
    cwd: String(saved.cwd || process.env.MAGPIE_PIRTEN_BRIDGE_CWD || process.env.MAGPIE_WORKSPACE || HOME),
    codexHome: String(saved.codexHome || process.env.MAGPIE_PIRTEN_CODEX_HOME || join(HOME, '.codex-pirten-bridge')),
    codexCli: String(saved.codexCli || process.env.MAGPIE_PIRTEN_CODEX_CMD || ''),
    nodeBin: String(saved.nodeBin || process.env.MAGPIE_PIRTEN_NODE || ''),
    consoleUrl: String(saved.consoleUrl || ''),
  };
}

export function saveConfig(patch) {
  const p = paths();
  const cur = loadConfig();
  const next = { ...cur };
  const allowed = ['baseUrl', 'model', 'port', 'cwd', 'codexHome', 'codexCli', 'nodeBin', 'consoleUrl'];
  for (const k of allowed) {
    if (patch[k] === undefined || patch[k] === null) continue;
    const v = String(patch[k]).trim();
    if (!v) continue;
    if (k === 'port') {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error('port 必须在 1024–65535 之间');
      next[k] = n;
    } else if (k === 'baseUrl') {
      if (!/^https?:\/\//i.test(v)) throw new Error('baseUrl 必须以 http:// 或 https:// 开头');
      next[k] = v.replace(/\/+$/, '');
    } else if (k === 'cwd' || k === 'codexHome' || k === 'codexCli' || k === 'nodeBin') {
      next[k] = resolve(v);
    } else {
      next[k] = v;
    }
  }
  writeJsonAtomic(p.config, next);
  return next;
}

function whichSync(name) {
  try {
    const out = Bun.which(name);
    return out ? String(out) : '';
  } catch {
    return '';
  }
}

function findCodexJs() {
  const roots = [
    process.env.MAGPIE_PIRTEN_CODEX_ROOT,
    join(HOME, 'AppData', 'Roaming', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
    join(HOME, '.npm-global', 'lib', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
    '/usr/local/lib/node_modules/@openai/codex/bin/codex.js',
    '/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js',
  ].filter(Boolean);
  for (const r of roots) {
    const candidate = r.endsWith('codex.js') ? r : join(r, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

// Returns the prefix used to launch Codex CLI `exec`: [node, codex.js] or [codex].
export function resolveCodexCommand(cfg = loadConfig()) {
  const nodeBin = cfg.nodeBin || whichSync('node') || (IS_WIN ? 'node.exe' : 'node');
  const explicit = cfg.codexCli ? resolve(cfg.codexCli) : '';
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`配置的 Codex CLI 路径不存在: ${explicit}`);
    return explicit.toLowerCase().endsWith('.js')
      ? { cmd: nodeBin, prefix: [nodeBin, explicit], source: 'configured-js' }
      : { cmd: explicit, prefix: [explicit], source: 'configured-bin' };
  }
  const onPath = whichSync('codex');
  if (onPath) return { cmd: onPath, prefix: [onPath], source: 'path' };
  const js = findCodexJs();
  if (js) return { cmd: nodeBin, prefix: [nodeBin, js], source: 'npm-global' };
  throw new Error('未找到 Codex CLI。请安装 npm i -g @openai/codex，或在设置页填写 Codex CLI 路径。');
}

export function writableCwd(cfg = loadConfig()) {
  let dir = cfg.cwd;
  try {
    dir = resolve(dir);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return HOME;
  }
}

// Create an isolated CODEX_HOME with a valid provider config derived from the
// user's own login (baseUrl + env_key). The API key itself is NEVER written to
// config.toml; it is injected only into the child process environment.
export function ensureCodexConfig(cfg = loadConfig()) {
  const dir = resolve(cfg.codexHome);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'config.toml');
  const providerBlock = [
    '[model_providers.pirten]',
    'name = "Pirten"',
    `base_url = "${cfg.baseUrl.replace(/"/g, '')}"`,
    'wire_api = "responses"',
    'env_key = "PIRTEN_API_KEY"',
    'supports_websockets = true',
  ].join('\n');
  if (!existsSync(file)) {
    writeFileSync(file, `model = "${cfg.model}"\nmodel_provider = "pirten"\n\n${providerBlock}\n\nsandbox_mode = "workspace-write"\n\n[tui]\nscreen_reader_detection_done = true\n\n[windows]\nsandbox = "elevated"\n`, 'utf8');
    return file;
  }
  const cur = readFileSync(file, 'utf8');
  let next = cur;
  if (!/\[model_providers\.pirten\]/m.test(next)) {
    next = `${next.trimEnd()}\n\n${providerBlock}\n`;
  } else {
    next = next.replace(/\[model_providers\.pirten\][\s\S]*?(?=\n\[|\s*$)/, providerBlock);
  }
  if (!/^sandbox_mode\s*=/m.test(next)) next = `sandbox_mode = "workspace-write"\n\n${next}`;
  if (next !== cur) writeFileSync(file, next, 'utf8');
  return file;
}

export function publicSettings(cfg, codex) {
  return {
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    port: cfg.port,
    cwd: cfg.cwd,
    codexHome: cfg.codexHome,
    codexCli: cfg.codexCli || codex?.cmd || '',
    codexSource: codex?.source || 'missing',
    consoleUrl: cfg.consoleUrl,
  };
}
