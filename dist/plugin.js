// Magpie provider bridge backed by the official Codex CLI client.
//
// Security:
//   - No API key is embedded in source, config.json, or logs. The user signs in
//     manually via the plugin page; the key is verified against Pirten and stored
//     in a user-private vault (DPAPI on Windows, 0600 file elsewhere).
//   - Loopback only (127.0.0.1), Origin-checked mutation endpoints, no CORS *.
//
// Grading quality (code-level HARD RULES, see lib/rules.mjs):
//   - NEVER kill a running Codex child; wait for natural task_complete
//   - reject runs without task_complete (stdout or disk rollout)
//   - quarantine incomplete/short threads so they are never resumed
//   - require minimum real completed events / tool calls and minimum prompt length
//   - inject mandatory quality rules into every fresh and resumed prompt
//   - drain gate for safe host restarts; 429 circuit breaker; 78-turn handoff
import { readFileSync, writeFileSync, appendFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  APP, IS_WIN, paths, readJson, writeJsonAtomic,
  loadConfig, saveConfig, resolveCodexCommand, ensureCodexConfig,
  writableCwd, publicSettings, DEFAULT_PORT,
} from '../lib/config.mjs';
import {
  login, logout, authStatus, resolveApiKey, signInError, maskKey, redact,
} from '../lib/auth.mjs';
import { HARD_RULES, QUALITY_HINT, RESUME_GUARD, assertRulesIntact } from '../lib/rules.mjs';
import {
  CONTINUITY_DEFAULTS, foldPromptParts, isCompactionRequest,
  classifyUpstreamLimit, deriveAlias,
} from '../lib/continuity.mjs';
import {
  probeBridge, autoPortCandidates, readPortFile, writePortFile,
  readManifestPorts, syncManifestPort,
} from '../lib/ports.mjs';

const PROTOCOL = 2;
const VERSION = '1.1.2';
const PKG_ROOT = join(import.meta.dir, '..');
const PAGE_DIR = join(PKG_ROOT, 'page');
const DECLARED_PORT = Number(process.env.MAGPIE_PIRTEN_BRIDGE_DECLARED_PORT || readManifestPorts(PKG_ROOT).declared);
const AUTO_MIN = Number(process.env.MAGPIE_PIRTEN_BRIDGE_AUTO_MIN || 4399);
const AUTO_MAX = Number(process.env.MAGPIE_PIRTEN_BRIDGE_AUTO_MAX || 4469);

const P = paths();
let cfg = loadConfig();
const sessions = readJson(P.sessions, {}) || {};
let activeRuns = 0;
let completedRuns = 0;
let incompleteRuns = 0;
let lastLaunch = 0;
let cooldownUntil = 0;
let cooldownReason = '';
const continuityStats = { folded: 0, archivedSegments: 0, omittedSegments: 0, redactions: 0, compactionBlocked: 0, handoffs: 0, limitHandled: 0 };
const loginAttempts = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(line, secret = '') {
  try {
    appendFileSync(P.log, `[${new Date().toISOString()}] ${redact(line, secret)}\n`, 'utf8');
  } catch {}
}

function loadQuarantine() {
  return readJson(P.quarantine, {}) || {};
}

function quarantineThread(key, threadId, reason) {
  if (!threadId) return;
  try {
    const q = loadQuarantine();
    q[threadId] = { key, reason, at: new Date().toISOString() };
    writeJsonAtomic(P.quarantine, q);
  } catch {}
  if (key && sessions[key]?.thread_id === threadId) {
    delete sessions[key];
    saveSessions();
  }
  incompleteRuns++;
  log(`QUARANTINE thread=${threadId} key=${key} reason=${reason}`);
}

function saveSessions() {
  try { writeJsonAtomic(P.sessions, sessions); } catch {}
}

function findRollout(codexHome, threadId) {
  if (!threadId) return null;
  const root = join(codexHome, 'sessions');
  if (!existsSync(root)) return null;
  let best = null;
  const walk = (dir, depth) => {
    if (depth > 5 || (!best && depth > 4)) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name.endsWith('.jsonl') && e.name.includes(threadId)) {
        try {
          const st = statSync(p);
          if (!best || st.mtimeMs > best.mtimeMs) best = { path: p, size: st.size, mtimeMs: st.mtimeMs };
        } catch {}
      }
    }
  };
  walk(root, 0);
  return best;
}

// Ground truth for completeness is the Codex rollout on disk, not the HTTP
// stdout stream: some gateways cancel at 300s while Codex reaches task_complete.
function rolloutEvidence(codexHome, threadId) {
  const found = findRollout(codexHome, threadId);
  if (!found) return { found: false, complete: false, finalText: '' };
  try {
    const raw = readFileSync(found.path, 'utf8');
    const complete = /"type"\s*:\s*"task_complete"/.test(raw);
    let finalText = '';
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith('{')) continue;
      try {
        const d = JSON.parse(line);
        if (d.type === 'response_item' && d.payload?.type === 'message' && d.payload.role === 'assistant') {
          const t = Array.isArray(d.payload.content)
            ? d.payload.content.map((x) => (typeof x === 'string' ? x : x?.text || '')).join('')
            : '';
          if (t.trim()) finalText = t;
        }
      } catch {}
    }
    return { found: true, complete, finalText };
  } catch {
    return { found: true, complete: false, finalText: '' };
  }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      if (part && typeof part.content === 'string') return part.content;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function promptParts(body) {
  const parts = [];
  if (typeof body.system === 'string' && body.system.trim()) parts.push(`[系统指令]\n${body.system}`);
  else if (Array.isArray(body.system)) parts.push(`[系统指令]\n${textOf(body.system)}`);

  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      const role = String(msg.role || 'user');
      const text = textOf(msg.content);
      if (text) parts.push(`[${role === 'assistant' ? '助手' : role === 'system' ? '系统指令' : '用户'}]\n${text}`);
    }
  } else if (typeof body.input === 'string') {
    parts.push(`[用户]\n${body.input}`);
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (typeof item === 'string') parts.push(`[用户]\n${item}`);
      else if (item && (item.type === 'message' || item.type === 'input_text' || item.role)) {
        const role = String(item.role || 'user');
        const text = textOf(item.content) || textOf(item.text);
        if (text) parts.push(`[${role === 'assistant' ? '助手' : '用户'}]\n${text}`);
      }
    }
  }
  if (!parts.length && typeof body.prompt === 'string') parts.push(`[用户]\n${body.prompt}`);
  return parts;
}

function sessionKey(req, body) {
  return (
    body.conversation_id ||
    body.session_id ||
    body.metadata?.conversation_id ||
    req.headers.get('x-conversation-id') ||
    'default'
  );
}

function assertHealthy() {
  if (Date.now() < cooldownUntil) {
    const err = new Error(
      `Upstream ${cooldownReason || 'rate-limited'}; bridge cooling down for ${Math.ceil((cooldownUntil - Date.now()) / 1000)}s. No Codex session started.`,
    );
    err.status = 429;
    err.code = 'rate_limit_error';
    throw err;
  }
}

async function runCodex(prompt, key, cwd, credential, onDelta) {
  assertRulesIntact();
  const started = Date.now();
  const apiKey = credential.apiKey;
  const state = sessions[key] || { turns: 0, userTurns: 0 };
  if (state.turns >= HARD_RULES.HANDOFF_TURNS) {
    delete sessions[key];
    saveSessions();
    continuityStats.handoffs++;
    log(`handoff key=${key} alias=${deriveAlias(key, continuityStats.handoffs)} turns=${state.turns}`, apiKey);
  }
  const thread = sessions[key]?.thread_id || undefined;
  activeRuns++;

  let codex;
  try {
    ensureCodexConfig(cfg);
    codex = resolveCodexCommand(cfg);
  } catch (e) {
    activeRuns--;
    const err = new Error(redact(String(e?.message || e), apiKey));
    err.status = 503;
    err.code = 'codex_unavailable';
    throw err;
  }

  const wait = HARD_RULES.MIN_INTERVAL_MS - (Date.now() - lastLaunch);
  if (wait > 0) await sleep(wait);
  lastLaunch = Date.now();

  const args = [...codex.prefix, 'exec'];
  if (thread) {
    // resume inherits the sandbox policy from the original thread (does not accept -s)
    args.push('resume', thread);
    args.push('--json', '--skip-git-repo-check', '--config', 'approval_policy=never', `${RESUME_GUARD}\n\n${prompt}`);
  } else {
    args.push('--json', '--skip-git-repo-check', '--config', 'approval_policy=never', '-s', 'workspace-write', '--cd', cwd, prompt);
  }

  const proc = Bun.spawn(args, {
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      CODEX_HOME: cfg.codexHome,
      PIRTEN_API_KEY: apiKey,
      // Ensure both Windows and POSIX sandbox are writable for real coding work.
      CODEX_SANDBOX: 'workspace-write',
    },
  });
  // HARD RULE: NEVER kill. A killed child leaves a half-written rollout.
  let softWarned = false;
  const softTimer = setTimeout(() => {
    softWarned = true;
    log(`SOFT-TIMEOUT active run ${Date.now() - started}ms key=${key}; continuing to natural task_complete (no kill)`, apiKey);
  }, HARD_RULES.SOFT_TIMEOUT_MS);

  let text = '';
  let stderr = '';
  let newThread = thread;
  let events = 0;
  let taskComplete = 0;
  let toolCalls = 0;
  try {
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line || !line.startsWith('{')) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'thread.started' && ev.thread_id) newThread = ev.thread_id;
          if (ev.type === 'event_msg' && (ev.payload?.type === 'task_complete' || ev.type === 'task_complete')) taskComplete++;
          if (ev.type === 'response_item' && /call$|command_execution|file_change/i.test(String(ev.payload?.type || ''))) toolCalls++;
          if (ev.type === 'item.completed') {
            events++;
            const itType = String(ev.item?.type || '');
            if (itType && itType !== 'agent_message' && itType !== 'reasoning' && !/message$/i.test(itType)) toolCalls++;
            if (ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') {
              const chunk = ev.item.text;
              text = ev.item.phase === 'final_answer' ? chunk : text ? text + chunk : chunk;
              if (onDelta) onDelta(chunk);
            }
          }
          if (ev.type === 'error') throw new Error(ev.message || 'codex error event');
        } catch (e) {
          if (e instanceof SyntaxError) continue;
          throw e;
        }
      }
    }
    stderr = await new Response(proc.stderr).text();
    const code = await proc.exited;
    if (code !== 0) {
      throw new Error(`codex exec exited ${code}: ${stderr.slice(-600) || text.slice(-600)}`);
    }
    const evidence = rolloutEvidence(cfg.codexHome, newThread);
    const completed = taskComplete >= 1 || evidence.complete;
    if (!completed) {
      throw new Error(`no task_complete in stdout or rollout (stream truncated, events=${events}, softWarned=${softWarned})`);
    }
    if (events < HARD_RULES.MIN_COMPLETED_EVENTS || toolCalls < HARD_RULES.MIN_TOOL_CALLS) {
      throw new Error(`short session rejected: events=${events} toolCalls=${toolCalls} (min ${HARD_RULES.MIN_COMPLETED_EVENTS}/${HARD_RULES.MIN_TOOL_CALLS})`);
    }
    const finalText = text || evidence.finalText;
    const errText = stderr + text;
    if (/429|Too Many Requests|retry limit/i.test(errText.slice(-500))) {
      throw new Error('exceeded retry limit, last status: 429 Too Many Requests');
    }
    if (/196608|当前单轮完整请求不能超过/i.test(errText.slice(-500))) {
      throw new Error('当前单轮完整请求不能超过 196608 字节，请缩短上下文或新开会话');
    }
    sessions[key] = {
      thread_id: newThread,
      turns: (sessions[key]?.turns || 0) + events,
      userTurns: (sessions[key]?.userTurns || 0) + 1,
      updated: new Date().toISOString(),
    };
    saveSessions();
    completedRuns++;
    log(`ok ${Date.now() - started}ms chars=${finalText.length} events=${events} tools=${toolCalls} complete=${taskComplete}/rollout=${evidence.complete} softWarned=${softWarned} thread=${newThread} total=${sessions[key].turns} keyHint=${credential.keyHint}`, apiKey);
    return finalText;
  } catch (e) {
    const msg = redact(String(e), apiKey);
    log(`fail ${Date.now() - started}ms key=${key} thread=${newThread || '-'} events=${events} complete=${taskComplete} ${msg.slice(0, 300)}`, apiKey);
    quarantineThread(key, newThread, `exception:${msg.slice(0, 160)}`);
    const limit = classifyUpstreamLimit(msg);
    if (limit) {
      continuityStats.limitHandled++;
      if (limit.cooldownMs > 0) {
        cooldownUntil = Date.now() + limit.cooldownMs;
        cooldownReason = limit.kind;
      }
      if (limit.handoff) {
        delete sessions[key];
        saveSessions();
        continuityStats.handoffs++;
      }
      log(`limit-handled kind=${limit.kind} cooldown=${limit.cooldownMs}ms handoff=${limit.handoff} alias=${deriveAlias(key, continuityStats.handoffs)}`, apiKey);
      let err;
      if (limit.kind === 'rate_429') {
        err = new Error('Upstream 429: circuit breaker opened for 300s to avoid grading empty sessions.');
        err.status = 429;
        err.code = 'rate_limit_error';
      } else if (limit.kind === 'suspend_403') {
        err = new Error('Upstream pass-rate suspension (403): bridge paused for 300s, incomplete thread quarantined.');
        err.status = 429;
        err.code = 'rate_limit_error';
      } else {
        err = new Error(`${limit.kind}: thread handed off to a fresh session; send a compact continuation prompt.`);
        err.status = 400;
        err.code = 'context_limit_error';
      }
      throw err;
    }
    const err = new Error(`Incomplete Codex run quarantined (no resume): ${msg.slice(0, 300)}`);
    err.status = 502;
    err.code = 'incomplete_session';
    throw err;
  } finally {
    clearTimeout(softTimer);
    activeRuns--;
  }
}

function sseHeaders() {
  return {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'connection': 'keep-alive',
  };
}

function chatChunk(id, model, delta, finish) {
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

function prepare(req, body) {
  assertRulesIntact();
  assertHealthy();
  const credential = resolveApiKey(cfg);
  if (!credential) throw signInError();
  const parts = promptParts(body);
  const userText = parts.filter((p) => p.startsWith('[用户]')).join('\n').replace(/^\[用户\]\n/gm, '').trim();
  if (!userText) {
    const err = new Error('empty user message');
    err.status = 400;
    err.code = 'invalid_request_error';
    throw err;
  }
  const key = sessionKey(req, body);
  const compaction = isCompactionRequest(parts);
  if (compaction) continuityStats.compactionBlocked++;
  if (!compaction && userText.length < HARD_RULES.MIN_PROMPT_CHARS && !userText.includes('\n')) {
    const err = new Error(
      `Probe-length prompt rejected locally (${userText.length} < ${HARD_RULES.MIN_PROMPT_CHARS} chars). Send a real coding task to avoid low-quality grading.`,
    );
    err.status = 400;
    err.code = 'invalid_request_error';
    throw err;
  }
  const folded = foldPromptParts(parts);
  if (folded.folded) {
    continuityStats.folded++;
    continuityStats.archivedSegments += folded.archived;
    continuityStats.omittedSegments += folded.omitted;
  }
  if (folded.redacted) continuityStats.redactions += folded.rulesHit;
  const composedPrompt = folded.parts.join('\n\n');
  return {
    key,
    credential,
    compaction,
    prompt: `${QUALITY_HINT}\n\n${composedPrompt}`,
    cwd: writableCwd(cfg),
    model: body.model || cfg.model,
    characterCount: userText.length,
    continuity: {
      folded: folded.folded,
      archived: folded.archived,
      omitted: folded.omitted,
      redacted: folded.redacted,
      totalBytes: folded.totalBytes,
      budget: CONTINUITY_DEFAULTS.MAX_PROMPT_BYTES,
    },
  };
}

// Magpie plugin pages live in a sandboxed iframe with an opaque origin
// (Origin: null). The HTML page carries a per-server token, so mutations from
// that frame require the token while arbitrary cross-origin sites still fail.
const PAGE_TOKEN = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('');
const PAGE_TOKEN_HEADER = 'x-bridge-token';

const listeningPorts = new Set();
function allowedOrigins() {
  const ports = listeningPorts.size ? [...listeningPorts] : [server?.port || cfg.port || DEFAULT_PORT];
  const out = new Set();
  for (const port of ports) {
    out.add(`http://127.0.0.1:${port}`);
    out.add(`http://localhost:${port}`);
  }
  return out;
}

function browserOriginOK(req) {
  const origin = req?.headers?.get?.('origin');
  return !origin || origin === 'null' || allowedOrigins().has(origin);
}

function assertSameOrigin(req) {
  const origin = req.headers.get('origin');
  if (!origin) return; // local CLI / curl without browser Origin
  const host = String(req.headers.get('host') || '').toLowerCase();
  const loopback = allowedOrigins().has(`http://${host}`);
  if (origin === 'null' && loopback && req.headers.get(PAGE_TOKEN_HEADER) === PAGE_TOKEN) return;
  if (loopback && (origin === `http://${host}` || origin === `https://${host}`)) return;
  const err = new Error('cross-origin mutation rejected');
  err.status = 403;
  err.code = 'forbidden_origin';
  throw err;
}

function securityHeaders(req) {
  const headers = {
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  };
  const origin = req?.headers?.get?.('origin');
  if (browserOriginOK(req) && origin) {
    headers.vary = 'Origin';
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-headers'] = `content-type, ${PAGE_TOKEN_HEADER}`;
    headers['access-control-allow-methods'] = 'GET, POST, DELETE, OPTIONS';
  }
  return headers;
}

function assertNotCompaction(prep) {
  if (!prep.compaction) return;
  const err = new Error('Local compaction interception: Pirten does not support context compaction; no Codex run or upstream call was made. Continue with a fresh compact conversation.');
  err.status = 400;
  err.code = 'pirten_compaction_blocked';
  throw err;
}

async function handleChat(req, body) {
  const prep = prepare(req, body);
  assertNotCompaction(prep);
  const { key, credential, prompt, cwd, model } = prep;
  const id = `chatcmpl-${crypto.randomUUID().slice(0, 12)}`;
  if (body.stream) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        try {
          await runCodex(prompt, key, cwd, credential, (delta) => {
            try {
              controller.enqueue(encoder.encode(chatChunk(id, model, { role: 'assistant', content: delta }, null)));
            } catch {}
          });
          controller.enqueue(encoder.encode(chatChunk(id, model, {}, 'stop')));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        } catch (e) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ error: { message: redact(String(e?.message || e), credential.apiKey), type: e?.code || 'server_error' } })}\n\n`),
          );
        } finally {
          controller.close();
        }
      },
    });
    return new Response(stream, { headers: { ...sseHeaders(), ...securityHeaders(req) } });
  }
  const text = await runCodex(prompt, key, cwd, credential);
  return Response.json({
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }, { headers: securityHeaders(req) });
}

async function handleResponses(req, body) {
  const prep = prepare(req, body);
  assertNotCompaction(prep);
  const { key, credential, prompt, cwd, model } = prep;
  const id = `resp-${crypto.randomUUID().slice(0, 12)}`;
  const text = await runCodex(prompt, key, cwd, credential);
  return Response.json({
    id,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model,
    output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }],
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  }, { headers: securityHeaders(req) });
}

function catalog() {
  return {
    object: 'list',
    data: [{
      id: cfg.model,
      object: 'model',
      created: 0,
      owned_by: 'pirten',
      display_name: `Pirten ${cfg.model} (via official Codex CLI, persistent session)`,
      max_input_tokens: 128000,
      max_output_tokens: 32000,
    }],
  };
}

function health() {
  let codex = null;
  try { codex = resolveCodexCommand(cfg); } catch {}
  return {
    app: APP,
    protocol: PROTOCOL,
    version: VERSION,
    configuration: 'manual-login-local-codex-cli',
    auth: { ...authStatus(cfg), keyHint: authStatus(cfg).keyHint },
    listen_ports: [...listeningPorts],
    declared_port: DECLARED_PORT,
    auto_port: listeningPorts.has(DECLARED_PORT) ? 'declared' : 'auto-selected',
    port_file: readPortFile(P.dir),
    settings: publicSettings(cfg, codex),
    cooldown_sec: Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000)),
    cooldown_reason: cooldownReason || '',
    active_runs: activeRuns,
    completed_runs: completedRuns,
    incomplete_runs: incompleteRuns,
    quarantined: Object.keys(loadQuarantine()).length,
    sessions: Object.keys(sessions).length,
    turns: Object.fromEntries(Object.entries(sessions).map(([k, v]) => [k, v.turns])),
    continuity: {
      stats: { ...continuityStats },
      defaults: { ...CONTINUITY_DEFAULTS, HANDOFF_TURNS: HARD_RULES.HANDOFF_TURNS },
      currentAlias: deriveAlias('active', continuityStats.handoffs),
      capabilities: [
        'lossless-checkpoint-folding',
        'outbound-secret-redaction',
        'local-compaction-interception',
        '100-call-and-250k-limit-handoff',
        '403-pass-rate-and-429-circuit-breaker',
        '78-turn-proactive-handoff',
      ],
    },
    rules_intact: assertRulesIntact(),
  };
}

async function fetchHandler(req) {
  try {
    return await route(req);
  } catch (e) {
    const status = e?.status === 429 ? 429 : e?.status === 401 ? 401 : e?.status === 403 ? 403 : e?.status === 400 ? 400 : e?.status === 502 ? 502 : e?.status === 503 ? 503 : 500;
    return Response.json(
      { error: { message: redact(String(e?.message || e)), type: e?.code || 'server_error' } },
      { status, headers: securityHeaders(req) },
    );
  }
}

function validatedUiOrigin(value) {
  if (!value) return '';
  try {
    const u = new URL(value);
    if ((u.protocol === 'http:' || u.protocol === 'https:') && u.origin === value
        && !u.username && !u.password) return u.origin;
  } catch {}
  return '';
}

async function servePage(file, req, contentType) {
  const url = new URL(req.url);
  let html = readFileSync(join(PAGE_DIR, file), 'utf8');
  html = html.replace('__THEME__', url.searchParams.get('theme') === 'dark' ? 'dark' : 'light');
  html = html.replace('__LANG__', /^zh/i.test(url.searchParams.get('lang') || 'zh') ? 'zh' : 'en');
  html = html.replaceAll('__BRIDGE_TOKEN__', PAGE_TOKEN);
  // An opaque iframe cannot match 'self'; allow only loopback service origins
  // plus the concrete uiOrigin supplied by the host when opening the page.
  const sources = [...allowedOrigins()];
  const ui = validatedUiOrigin(url.searchParams.get('uiOrigin'));
  if (ui) sources.push(ui);
  const allow = [...new Set(sources)].join(' ');
  return new Response(html, {
    headers: {
      'content-type': contentType,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-security-policy': `default-src 'none'; script-src ${allow}; style-src ${allow} 'unsafe-inline'; connect-src ${allow}; img-src ${allow} data:; form-action ${allow}; base-uri 'none'`,
    },
  });
}

async function route(req) {
  const url = new URL(req.url);
  const p = url.pathname;

  if (req.method === 'OPTIONS' && browserOriginOK(req)) {
    return new Response(null, { status: 204, headers: securityHeaders(req) });
  }

  // Loopback login / settings UI (also the iframe target for Magpie plugin page).
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) return servePage('service.html', req, 'text/html; charset=utf-8');
  if (req.method === 'GET' && p === '/service.js') return servePage('service.js', req, 'text/javascript; charset=utf-8');
  if (req.method === 'GET' && p === '/service.css') return servePage('service.css', req, 'text/css; charset=utf-8');

  if (req.method === 'GET' && (p === '/_pirten-bridge/health' || p === '/health')) {
    return Response.json(health(), { headers: securityHeaders(req) });
  }
  if (req.method === 'GET' && p === '/_pirten-bridge/drain') {
    const safe = activeRuns === 0 && Date.now() >= cooldownUntil;
    return Response.json(
      { safe_to_restart: safe, active_runs: activeRuns, cooldown_sec: Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000)) },
      { status: safe ? 200 : 409, headers: securityHeaders(req) },
    );
  }
  if (req.method === 'GET' && p === '/_pirten-bridge/rules') {
    return Response.json({ version: VERSION, integrity: assertRulesIntact(), rules: HARD_RULES }, { headers: securityHeaders(req) });
  }
  if (req.method === 'GET' && p === '/_pirten-bridge/auth/status') {
    return Response.json(authStatus(cfg), { headers: securityHeaders(req) });
  }
  if (req.method === 'POST' && p === '/_pirten-bridge/auth/login') {
    assertSameOrigin(req);
    const now = Date.now();
    while (loginAttempts.length && now - loginAttempts[0] > 300_000) loginAttempts.shift();
    if (loginAttempts.length >= 10) {
      const err = new Error('登录尝试过于频繁，请 5 分钟后再试。');
      err.status = 429;
      err.code = 'rate_limit_error';
      throw err;
    }
    loginAttempts.push(now);
    const body = await req.json();
    const baseUrl = String(body.baseUrl || cfg.baseUrl).trim();
    const model = String(body.model || cfg.model).trim();
    if (body.baseUrl || body.model || body.consoleUrl) {
      cfg = saveConfig({ baseUrl, model, consoleUrl: body.consoleUrl });
    }
    const result = await login({ apiKey: String(body.apiKey || ''), baseUrl: cfg.baseUrl, model: cfg.model });
    log(`LOGIN ok keyHint=${result.keyHint} encryption=${result.encryption} baseUrl=${result.baseUrl}`);
    cooldownUntil = 0;
    cooldownReason = '';
    return Response.json({ ...result, settings: publicSettings(cfg, safeCodex()) }, { headers: securityHeaders(req) });
  }
  if (req.method === 'DELETE' && p === '/_pirten-bridge/auth/logout') {
    assertSameOrigin(req);
    const out = logout();
    log('LOGOUT');
    return Response.json(out, { headers: securityHeaders(req) });
  }
  if (req.method === 'POST' && p === '/_pirten-bridge/settings') {
    assertSameOrigin(req);
    const body = await req.json();
    cfg = saveConfig(body);
    return Response.json({ ok: true, settings: publicSettings(cfg, safeCodex()), auth: authStatus(cfg) }, { headers: securityHeaders(req) });
  }
  if (req.method === 'GET' && (p === '/v1/models' || p === '/models')) {
    return Response.json(catalog(), { headers: securityHeaders(req) });
  }
  if (req.method === 'POST' && (p === '/v1/chat/completions' || p === '/chat/completions')) {
    return handleChat(req, await req.json());
  }
  if (req.method === 'POST' && (p === '/v1/responses' || p === '/responses')) {
    return handleResponses(req, await req.json());
  }
  return Response.json({ error: { message: `not found: ${req.method} ${p}`, type: 'invalid_request_error' } }, { status: 404, headers: securityHeaders(req) });
}

function safeCodex() {
  try { return resolveCodexCommand(cfg); } catch { return null; }
}

function quarantineStaleOnBoot() {
  const now = Date.now();
  for (const [key, s] of Object.entries(sessions)) {
    if (!s?.thread_id || !s.updated) continue;
    if (now - Date.parse(s.updated) > HARD_RULES.BOOT_QUARANTINE_WINDOW_MS) continue;
    const ev = rolloutEvidence(cfg.codexHome, s.thread_id);
    if (ev.found && !ev.complete) {
      quarantineThread(key, s.thread_id, 'boot-check: rollout without task_complete (host interrupted)');
    }
  }
}

let server = null;
export async function start(opts = {}) {
  if (server) return server;
  assertRulesIntact();
  quarantineStaleOnBoot();
  const preferred = Number(opts.port ?? cfg.port ?? process.env.MAGPIE_PIRTEN_BRIDGE_PORT ?? DEFAULT_PORT);
  const declared = DECLARED_PORT;
  const ephemeral = preferred === 0;

  // 1) Reuse an already-running bridge instance on the preferred/declared ports.
  //    Magpie often spawns a second plugin-host while the old one is still
  //    alive; probing prevents "no loopback port could be bound" failures.
  if (!ephemeral) {
    const portFile = readPortFile(P.dir);
    const probePorts = [...new Set([
      portFile?.port,
      ...(Array.isArray(portFile?.ports) ? portFile.ports : []),
      declared,
      preferred,
    ].filter((p) => Number.isInteger(Number(p)) && Number(p) > 0).map(Number))];
    for (const p of probePorts) {
      const alive = await probeBridge(p);
      if (!alive || !Array.isArray(alive.listen_ports) || !alive.listen_ports.length) continue;
      if (alive.version !== VERSION) {
        log(`auto reuse skipped: 127.0.0.1:${p} runs v${alive.version}, current v${VERSION}`);
        continue;
      }
      for (const lp of alive.listen_ports) {
        const n = Number(lp);
        if (Number.isInteger(n) && n > 0) listeningPorts.add(n);
      }
      cfg.port = listeningPorts.has(declared) ? declared : Number(alive.listen_ports[0]);
      log(`auto reused live bridge on 127.0.0.1:${p} ports=${[...listeningPorts].join(',')} v${alive.version}`);
      server = { port: cfg.port, reused: true, stop() {} };
      return server;
    }
  }

  // 2) Keep the declared page port first so the Magpie iframe lands on the live
  //    service on the first hop. If it is occupied by another program, scan
  //    forward to the next free loopback ports automatically.
  const candidates = ephemeral ? [0] : autoPortCandidates({ preferred, declared, min: AUTO_MIN, max: AUTO_MAX });
  const desired = ephemeral ? 1 : 2;
  let declaredBound = false;
  for (const p of candidates) {
    if (listeningPorts.size >= desired) break;
    try {
      const s = Bun.serve({ hostname: '127.0.0.1', port: p, fetch: fetchHandler });
      if (!server) server = s;
      listeningPorts.add(s.port);
      if (s.port === declared) declaredBound = true;
      log(`listening on 127.0.0.1:${s.port} v${VERSION} dataDir=${P.dir}`);
      if (!ephemeral && (declaredBound || listeningPorts.has(preferred)) && listeningPorts.size >= desired) break;
    } catch (e) {
      log(`auto-bind skipped 127.0.0.1:${p}: ${String(e?.message || e).slice(0, 140)}`);
    }
  }

  // 3) Last-resort fallback: let the OS pick a free ephemeral port.
  if (!server) {
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: fetchHandler });
    listeningPorts.add(server.port);
    log(`auto fallback ephemeral 127.0.0.1:${server.port} v${VERSION}`);
  }

  const mainPort = listeningPorts.has(declared) ? declared
    : (listeningPorts.has(preferred) ? preferred : server.port);
  cfg.port = mainPort;
  writePortFile(P.dir, {
    app: APP,
    port: mainPort,
    ports: [...listeningPorts],
    declared,
    version: VERSION,
    ts: new Date().toISOString(),
  });
  if (!declaredBound && mainPort !== declared && syncManifestPort(PKG_ROOT, mainPort, declared)) {
    log(`auto port conflict on declared ${declared}; switched to ${mainPort}, plugin manifest updated`);
  }
  return server;
}

export default {
  id: APP,
  server: async (_input, opts = {}) => {
    await start(opts);
    return {};
  },
};

export { HARD_RULES, assertRulesIntact };

if (import.meta.main) {
  await start();
  console.log(`${APP} v${VERSION} listening on 127.0.0.1:${cfg.port}`);
}
