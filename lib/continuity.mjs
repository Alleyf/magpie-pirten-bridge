// Fused Pirten long-conversation continuity & protection layer.
// Core algorithms adapted (MIT) from the local installed plugins:
//   - magpie-pirten-continuation  (lossless JSON checkpoint folding, outbound redaction,
//     session-limit classification, deterministic alias derivation)
//   - magpie-plugin-gateways      (Pirten compaction interception, 100-call / 250K /
//     turn-limit detection, 403 pass-rate suspension cooling)
//
// Pure JS, zero I/O, no network calls. Runs inside the bridge process on the
// already-assembled prompt before Codex CLI is spawned; it never initiates a
// conversation or an API request by itself.

export const CONTINUITY_DEFAULTS = Object.freeze({
  MAX_PROMPT_BYTES: 150_000,     // below Pirten's 196608-byte single-request cap
  RETAIN_BYTES: 60_000,          // recent live context kept verbatim
  MAX_ARCHIVE_BYTES: 24_000,     // serialized checkpoint ceiling
  MIN_FOLD_PARTS: 6,
});

const CHECKPOINT_HEADER = 'Earlier conversation, preserved verbatim as JSON records (no summary, no rewriting). '
  + 'Original roles and tool results are retained as historical context; continue from the live messages below.\n'
  + '<pirten-bridge-checkpoint>\n';
const CHECKPOINT_FOOTER = '\n</pirten-bridge-checkpoint>';

const SECRET_RULES = [
  [/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,16384}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/(^|[^A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g, '$1[REDACTED_JWT]'],
  [/(^|[^A-Za-z0-9_])(sk-(?:proj|svcacct|admin|ant|or)-[A-Za-z0-9_-]{4,})/g, '$1[REDACTED_KEY]'],
  [/(^|[^A-Za-z0-9_-])(sk-[A-Za-z0-9_-]{12,})/g, '$1[REDACTED_KEY]'],
  [/(^|[^A-Za-z0-9_])((?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,})/g, '$1[REDACTED_KEY]'],
  [/(^|[^A-Za-z0-9_-])((?:gh[pousr]|github_pat)_[A-Za-z0-9_]{12,})/g, '$1[REDACTED_TOKEN]'],
  [/(^|[^A-Za-z0-9_-])(glpat-[A-Za-z0-9_-]{12,})/g, '$1[REDACTED_TOKEN]'],
  [/(^|[^A-Za-z0-9_-])(AKIA|ASIA)[0-9A-Z]{16}/g, '$1[REDACTED_AWS]'],
  [/(^|[^A-Za-z0-9_-])(AIza[0-9A-Za-z_-]{20,})/g, '$1[REDACTED_KEY]'],
  [/(^|[^A-Za-z0-9_-])(xox[baprs]-[A-Za-z0-9-]{12,})/g, '$1[REDACTED_TOKEN]'],
  [/(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/gi, '$1[REDACTED_BEARER]'],
];

const COMPACTION_RE = /(?:CONTEXT CHECKPOINT COMPACTION|context compaction\s+(?:summary|request)|compaction summary request|summarize\s+(?:the\s+)?(?:conversation|context)\s+(?:so\s+far|for\s+compaction|to\s+compact)|"request_kind"\s*:\s*"compaction"|compaction_trigger)/i;

const byteLen = (s) => new TextEncoder().encode(String(s ?? '')).length;

export function redactSecrets(text) {
  let out = String(text ?? '');
  let hits = 0;
  for (const [re, replacement] of SECRET_RULES) {
    const before = out;
    out = out.replace(re, replacement);
    if (out !== before) hits++;
  }
  return { text: out, redacted: hits > 0, rulesHit: hits };
}

// Only inspect the newest user segment so historical replay of an old compaction
// result never misclassifies an ordinary follow-up turn.
export function isCompactionRequest(parts) {
  if (!Array.isArray(parts) || !parts.length) return false;
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = String(parts[i] ?? '');
    if (!p.startsWith('[用户]')) continue;
    return COMPACTION_RE.test(p);
  }
  return false;
}

// Lossless checkpoint folding: older segments are serialized as JSON records
// (not summarized or truncated semantically); the most recent live context is
// preserved verbatim. A strict UTF-8 byte budget protects the 196608-byte cap.
export function foldPromptParts(parts, options = {}) {
  const cfg = { ...CONTINUITY_DEFAULTS, ...options };
  const list = Array.isArray(parts) ? parts.filter((p) => typeof p === 'string' && p.trim()) : [];
  let redacted = false;
  let rulesHit = 0;
  const clean = list.map((p) => {
    const r = redactSecrets(p);
    if (r.redacted) { redacted = true; rulesHit += r.rulesHit; }
    return r.text;
  });

  const totalBytes = clean.reduce((n, p) => n + byteLen(p) + 2, 0);
  if (totalBytes <= cfg.MAX_PROMPT_BYTES && clean.length < cfg.MIN_FOLD_PARTS) {
    return { parts: clean, folded: false, archived: 0, omitted: 0, totalBytes, redacted, rulesHit };
  }

  // Keep newest segments verbatim up to RETAIN_BYTES; always keep the last segment.
  const keep = [];
  let keepBytes = 0;
  for (let i = clean.length - 1; i >= 0; i--) {
    const size = byteLen(clean[i]) + 2;
    if (keep.length === 0 || keepBytes + size <= cfg.RETAIN_BYTES) {
      keep.unshift(clean[i]);
      keepBytes += size;
    } else {
      break;
    }
  }
  const archivedParts = clean.slice(0, clean.length - keep.length);
  if (!archivedParts.length) {
    return { parts: clean, folded: false, archived: 0, omitted: 0, totalBytes, redacted, rulesHit };
  }

  const encoded = archivedParts.map((p, idx) => ({ i: idx, record: p }));
  let checkpoint = CHECKPOINT_HEADER + JSON.stringify(encoded, null, 1) + CHECKPOINT_FOOTER;
  let omitted = 0;
  // If the archive itself exceeds budget, drop oldest records and mark the omission
  // explicitly rather than silently corrupting or summarizing them.
  while (byteLen(checkpoint) > cfg.MAX_ARCHIVE_BYTES && encoded.length > 1) {
    encoded.shift();
    omitted++;
    checkpoint = CHECKPOINT_HEADER
      + `[${omitted} earliest records omitted to satisfy the byte budget; no summary was generated]\n`
      + JSON.stringify(encoded, null, 1) + CHECKPOINT_FOOTER;
  }
  const out = [checkpoint, ...keep];
  return {
    parts: out,
    folded: true,
    archived: archivedParts.length - omitted,
    omitted,
    totalBytes: out.reduce((n, p) => n + byteLen(p) + 2, 0),
    redacted,
    rulesHit,
  };
}

export function classifyUpstreamLimit(message) {
  const text = String(message ?? '');
  if (/429|Too Many Requests|retry limit|exceeded retry limit/i.test(text)) {
    return { kind: 'rate_429', cooldownMs: 300_000, handoff: false };
  }
  if (/403|通过率|暂停|suspend|pass.?rate/i.test(text)) {
    return { kind: 'suspend_403', cooldownMs: 300_000, handoff: true };
  }
  if (/196608|当前单轮完整请求不能超过|request too large/i.test(text)) {
    return { kind: 'request_too_large', cooldownMs: 60_000, handoff: true };
  }
  if (/250\s*[kK]|上下文已接近|context.?length|token limit|超限.*上下文/i.test(text)) {
    return { kind: 'context_limit', cooldownMs: 60_000, handoff: true };
  }
  if (/本会话累计调用已达\s*\d+\s*次上限|累计调用.*上限|call.?limit/i.test(text)) {
    return { kind: 'call_limit', cooldownMs: 0, handoff: true };
  }
  if (/当前会话已达\s*\d+\s*轮上限|轮上限|turn.?limit/i.test(text)) {
    return { kind: 'turn_limit', cooldownMs: 0, handoff: true };
  }
  return null;
}

export function fnv1aHex(text) {
  let h = 0x811c9dc5;
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

// Deterministic, non-reversible upstream session alias for a given session key
// and handoff epoch. Mirrors the alias rotation concept from continuation/relay
// without logging or persisting the original session identifier.
export function deriveAlias(seed, epoch = 0) {
  return `pb-${fnv1aHex(`${seed}:${epoch}`)}-${Math.max(0, Math.floor(epoch))}`;
}
