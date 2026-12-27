// Automatic loopback port selection and conflict avoidance.
// Magpie opens the plugin page at the port declared in package.json, so the
// service tries to keep that port first. If it is occupied by an unrelated
// local program, the service picks the next free loopback port, records it in
// port.json, and (for installed packages) updates the plugin manifest so a
// Magpie reload lands on the live port automatically.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const APP_ID = 'magpie-pirten-bridge';
export const AUTO_PORT_MIN = 4399;
export const AUTO_PORT_MAX = 4469;

export async function probeBridge(port, timeoutMs = 350) {
  const n = Number(port);
  if (!Number.isInteger(n) || n <= 0 || n > 65535) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${n}/_pirten-bridge/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const j = await res.json();
    if (j?.app !== APP_ID || j?.protocol !== 2) return null;
    return j;
  } catch {
    return null;
  }
}

export function autoPortCandidates({ preferred, declared, min = AUTO_PORT_MIN, max = AUTO_PORT_MAX }) {
  const out = [];
  const add = (p) => {
    const n = Number(p);
    if (Number.isInteger(n) && n >= 1 && n <= 65535 && !out.includes(n)) out.push(n);
  };
  add(declared);
  add(preferred);
  for (let p = min; p <= max; p++) add(p);
  add(preferred); // ensure preferred stays ahead of the far end of the scan
  return [...new Set(out)];
}

export function readPortFile(dataDir) {
  try {
    const p = join(dataDir, 'port.json');
    if (!existsSync(p)) return null;
    const j = JSON.parse(readFileSync(p, 'utf8'));
    return Number.isInteger(j?.port) && j.port > 0 ? j : null;
  } catch {
    return null;
  }
}

export function writePortFile(dataDir, info) {
  try {
    writeFileSync(join(dataDir, 'port.json'), JSON.stringify(info, null, 2) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function readManifestPorts(pkgRoot) {
  try {
    const j = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
    return {
      declared: Number(j?.magpie?.page?.service?.port ?? j?.magpie?.options?.port ?? 4399),
      manifest: j,
    };
  } catch {
    return { declared: 4399, manifest: null };
  }
}

export function syncManifestPort(pkgRoot, port, declared) {
  // Never rewrite the source checkout (tests / development); only installed packages.
  if (!String(pkgRoot).includes('node_modules')) return false;
  const n = Number(port);
  if (!Number.isInteger(n) || n <= 0 || n > 65535 || n === Number(declared)) return false;
  try {
    const file = join(pkgRoot, 'package.json');
    const j = JSON.parse(readFileSync(file, 'utf8'));
    if (j?.magpie?.page?.service?.port === n && j?.magpie?.options?.port === n) return false;
    if (j?.magpie?.page?.service) j.magpie.page.service.port = n;
    if (j?.magpie?.options) j.magpie.options.port = n;
    writeFileSync(file, JSON.stringify(j, null, 2) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}
