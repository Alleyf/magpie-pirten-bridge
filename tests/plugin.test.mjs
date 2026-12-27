import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let dir, bridge, upstream, base, upBase;
const KEY = 'sk-test-endpoint-key-9876543210fedcba';
let plugin;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'pirten-bridge-http-'));
  process.env.MAGPIE_PIRTEN_BRIDGE_DATA = dir;
  delete process.env.PIRTEN_API_KEY;
  upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req) => {
      if (new URL(req.url).pathname === '/v1/models') {
        return Response.json({ data: [{ id: 'gpt-6.3-astra' }] });
      }
      return new Response('not found', { status: 404 });
    },
  });
  upBase = `http://127.0.0.1:${upstream.port}/v1`;
  plugin = await import('../dist/plugin.js');
  bridge = await plugin.start({ port: 0 });
  base = `http://127.0.0.1:${bridge.port}`;
});

afterAll(() => {
  try { bridge?.stop(true); } catch {}
  try { upstream?.stop(true); } catch {}
  rmSync(dir, { recursive: true, force: true });
  delete process.env.MAGPIE_PIRTEN_BRIDGE_DATA;
});

describe('loopback login UI and API', () => {
  test('serves login page with strict CSP and no embedded secrets', async () => {
    const r = await fetch(base + '/?uiOrigin=' + encodeURIComponent(base));
    expect(r.status).toBe(200);
    const csp = r.headers.get('content-security-policy') || '';
    expect(csp).toContain('connect-src ' + base);
    expect(csp).not.toContain("'self'");
    expect(r.headers.get('x-frame-options')).toBeNull();
    const html = await r.text();
    expect(html).toContain('人工登录');
    expect(html).toContain('name="bridge-token"');
    expect(html).not.toContain(KEY);
    const js = await fetch(base + '/service.js');
    expect(js.status).toBe(200);
  });

  test('sandboxed iframe (Origin: null) can read status but cannot mutate without page token', async () => {
    const opts = { headers: { origin: 'null' } };
    const status = await fetch(base + '/_pirten-bridge/auth/status', opts);
    expect(status.status).toBe(200);
    expect(status.headers.get('access-control-allow-origin')).toBe('null');
    const denied = await fetch(base + '/_pirten-bridge/settings', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'null' },
      body: JSON.stringify({ consoleUrl: 'https://example.org' }),
    });
    expect(denied.status).toBe(403);
    const preflight = await fetch(base + '/_pirten-bridge/settings', {
      method: 'OPTIONS', headers: { origin: 'null' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-headers')).toContain('x-bridge-token');
    const html = await (await fetch(base + '/')).text();
    const token = html.match(/name="bridge-token" content="([a-f0-9]+)"/)?.[1];
    expect(token).toBeTruthy();
    const allowed = await fetch(base + '/_pirten-bridge/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'null', 'x-bridge-token': token },
      body: JSON.stringify({ consoleUrl: 'https://example.org' }),
    });
    expect(allowed.status).toBe(200);
  });

  test('chat is blocked until manual login', async () => {
    const status = await (await fetch(base + '/_pirten-bridge/auth/status')).json();
    expect(status.authenticated).toBe(false);
    expect(status.signInRequired).toBe(true);
    const r = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: '请对这个项目做一次真实的代码审查并运行测试' }] }),
    });
    expect(r.status).toBe(401);
    expect((await r.json()).error.type).toBe('sign_in_required');
  });

  test('cross-origin login is rejected', async () => {
    const r = await fetch(base + '/_pirten-bridge/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ apiKey: KEY, baseUrl: upBase }),
    });
    expect(r.status).toBe(403);
  });

  test('manual login validates key, never leaks it, and probe prompts are rejected', async () => {
    const r = await fetch(base + '/_pirten-bridge/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ apiKey: KEY, baseUrl: upBase, model: 'gpt-6.3-astra' }),
    });
    expect(r.status).toBe(200);
    const d = await r.json();
    expect(d.authenticated).toBe(true);
    expect(d.keyHint).toBe('sk-…dcba');
    expect(JSON.stringify(d)).not.toContain(KEY);

    const health = await (await fetch(base + '/_pirten-bridge/health')).json();
    expect(health.auth.authenticated).toBe(true);
    expect(health.rules_intact).toBe(true);
    expect(JSON.stringify(health)).not.toContain(KEY);

    const rules = await (await fetch(base + '/_pirten-bridge/rules')).json();
    expect(rules.integrity).toBe(true);
    expect(rules.rules.NEVER_KILL_CODEX).toBe(true);
    expect(rules.rules.MIN_PROMPT_CHARS).toBeGreaterThanOrEqual(120);

    const drain = await fetch(base + '/_pirten-bridge/drain');
    expect(drain.status).toBe(200);
    expect((await drain.json()).safe_to_restart).toBe(true);

    const probe = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(probe.status).toBe(400);
    expect((await probe.json()).error.message).toContain('Probe-length');

    // Fused protection: compaction is blocked locally before any Codex spawn or upstream call.
    const compaction = await fetch(base + '/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-6.3-astra',
        input: [{ role: 'user', content: 'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM.' }],
      }),
    });
    expect(compaction.status).toBe(400);
    expect((await compaction.json()).error.type).toBe('pirten_compaction_blocked');
    const fused = health.continuity;
    expect(fused.capabilities.length).toBeGreaterThanOrEqual(6);
    expect(fused.defaults.HANDOFF_TURNS).toBe(78);
    expect(fused.defaults.MAX_PROMPT_BYTES).toBeLessThan(196608);
    const healthAfter = await (await fetch(base + '/_pirten-bridge/health')).json();
    expect(healthAfter.continuity.stats.compactionBlocked).toBeGreaterThanOrEqual(1);
    expect(healthAfter.active_runs).toBe(0);

    const lo = await fetch(base + '/_pirten-bridge/auth/logout', { method: 'DELETE', headers: { origin: base } });
    expect(lo.status).toBe(200);
    expect((await (await fetch(base + '/_pirten-bridge/auth/status')).json()).authenticated).toBe(false);
  });
});
