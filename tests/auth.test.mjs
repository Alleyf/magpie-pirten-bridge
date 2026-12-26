import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let dir;
const KEY = 'sk-test-manual-login-key-1234567890abcdef';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pirten-bridge-auth-'));
  process.env.MAGPIE_PIRTEN_BRIDGE_DATA = dir;
  delete process.env.PIRTEN_API_KEY;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.MAGPIE_PIRTEN_BRIDGE_DATA;
});

const mockFetch = (status = 200) => async (url, init) => {
  expect(url).toBe('https://api.pirten.com/v1/models');
  expect(init.headers.authorization).toBe(`Bearer ${KEY}`);
  return { ok: status === 200, status, json: async () => ({ data: [{ id: 'gpt-6.3-astra' }] }) };
};

describe('manual sign-in and credential vault', () => {
  test('masks and redacts keys', async () => {
    const { maskKey, redact, verifyApiKey } = await import('../lib/auth.mjs');
    expect(maskKey(KEY)).toBe('sk-…cdef');
    expect(redact(`error with ${KEY} inside`, KEY)).toBe('error with <REDACTED> inside');
    const ok = await verifyApiKey(KEY, 'https://api.pirten.com/v1', mockFetch());
    expect(ok.models).toEqual(['gpt-6.3-astra']);
    await expect(verifyApiKey('short', 'https://api.pirten.com/v1', mockFetch())).rejects.toThrow('格式不正确');
    await expect(verifyApiKey(KEY, 'https://api.pirten.com/v1', mockFetch(401))).rejects.toThrow('401');
  });

  test('login stores encrypted secret and logout removes it', async () => {
    const { login, loadCredential, logout, resolveApiKey, authStatus } = await import('../lib/auth.mjs');
    const dpapi = (action, payload) => (action === 'enc' ? 'DPAPI_CIPHERTEXT_FAKE' : Buffer.from(KEY).toString('base64'));
    const res = await login({ apiKey: KEY, baseUrl: 'https://api.pirten.com/v1', model: 'gpt-6.3-astra', fetcher: mockFetch(), dpapiImpl: dpapi });
    expect(res.authenticated).toBe(true);
    expect(res.keyHint).toBe('sk-…cdef');
    expect(res.encryption).toBe('dpapi');

    const file = join(dir, 'credentials.json');
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf8')).not.toContain(KEY); // ciphertext only

    const cred = loadCredential({ dpapiImpl: dpapi });
    expect(cred.apiKey).toBe(KEY);
    expect(resolveApiKey({}, { dpapiImpl: dpapi }).source).toBe('manual-login');
    expect(authStatus({ baseUrl: 'https://api.pirten.com/v1', model: 'gpt-6.3-astra' }, { dpapiImpl: dpapi }).authenticated).toBe(true);

    logout();
    expect(existsSync(file)).toBe(false);
    expect(resolveApiKey({}, { dpapiImpl: dpapi })).toBeNull();
    expect(authStatus({}, { dpapiImpl: dpapi }).signInRequired).toBe(true);
  });

  test('DPAPI decrypt failure fails closed', async () => {
    const { login, loadCredential } = await import('../lib/auth.mjs');
    await login({ apiKey: KEY, baseUrl: 'https://api.pirten.com/v1', fetcher: mockFetch(), dpapiImpl: (a) => (a === 'enc' ? 'CIPHER' : null) });
    expect(loadCredential({ dpapiImpl: (a) => (a === 'enc' ? 'CIPHER' : null) })).toBeNull();
  });
});
