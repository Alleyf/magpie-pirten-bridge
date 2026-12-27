import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  APP_ID, probeBridge, autoPortCandidates, readPortFile, writePortFile,
  readManifestPorts, syncManifestPort,
} from '../lib/ports.mjs';

let dir, foreign, bridgeLike;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pirten-ports-'));
  foreign = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('other app') });
  bridgeLike = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: () => Response.json({ app: APP_ID, protocol: 2, version: '9.9.9', listen_ports: [4711, 4712] }),
  });
});

afterAll(() => {
  try { foreign?.stop(true); } catch {}
  try { bridgeLike?.stop(true); } catch {}
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
});

describe('automatic port selection', () => {
  test('candidate order prefers declared port, then preferred port, then auto range', () => {
    const list = autoPortCandidates({ preferred: 4701, declared: 4700, min: 4702, max: 4706 });
    expect(list.slice(0, 3)).toEqual([4700, 4701, 4702]);
    expect(list).toContain(4706);
    expect(new Set(list).size).toBe(list.length);
  });

  test('probeBridge ignores foreign services and recognizes this bridge', async () => {
    expect(await probeBridge(foreign.port)).toBeNull();
    const j = await probeBridge(bridgeLike.port);
    expect(j?.app).toBe(APP_ID);
    expect(j?.protocol).toBe(2);
    expect(j?.listen_ports).toEqual([4711, 4712]);
  });

  test('port.json round-trip records the active port', () => {
    expect(readPortFile(dir)).toBeNull();
    expect(writePortFile(dir, { app: APP_ID, port: 4702, ports: [4702, 4703], version: '1.1.2' })).toBe(true);
    expect(readPortFile(dir)?.port).toBe(4702);
    writeFileSync(join(dir, 'port.json'), '{broken', 'utf8');
    expect(readPortFile(dir)).toBeNull();
  });

  test('manifest port sync only touches installed packages, never source checkout', () => {
    const src = join(dir, 'source-pkg');
    const installed = join(dir, 'node_modules', 'magpie-pirten-bridge');
    const makePkg = (p) => {
      mkdirSync(p, { recursive: true });
      const f = join(p, 'package.json');
      writeFileSync(f, JSON.stringify({ magpie: { page: { service: { port: 4399 } }, options: { port: 4399 } } }), 'utf8');
      return f;
    };
    const srcFile = makePkg(src);
    const instFile = makePkg(installed);
    expect(syncManifestPort(src, 4702, 4399)).toBe(false);
    expect(JSON.parse(readFileSync(srcFile, 'utf8')).magpie.options.port).toBe(4399);
    expect(syncManifestPort(installed, 4702, 4399)).toBe(true);
    const updated = JSON.parse(readFileSync(instFile, 'utf8'));
    expect(updated.magpie.page.service.port).toBe(4702);
    expect(updated.magpie.options.port).toBe(4702);
    expect(readManifestPorts(installed).declared).toBe(4702);
    expect(syncManifestPort(installed, 4702, 4702)).toBe(false);
  });
});
