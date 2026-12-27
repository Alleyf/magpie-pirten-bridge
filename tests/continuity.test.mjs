import { describe, expect, test } from 'bun:test';
import {
  CONTINUITY_DEFAULTS, redactSecrets, isCompactionRequest,
  foldPromptParts, classifyUpstreamLimit, deriveAlias, fnv1aHex,
} from '../lib/continuity.mjs';

describe('fused continuity algorithms (pure, zero network)', () => {
  test('redacts common secret formats without touching the original string', () => {
    const key = 'sk-continuity-local-test-9876543210';
    const text = `key=${key} jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij bearer=Bearer abcdefghijklmnopqrstuvwx`;
    const out = redactSecrets(text);
    expect(out.redacted).toBe(true);
    expect(out.text).not.toContain(key);
    expect(out.text).toContain('[REDACTED_KEY]');
    expect(out.text).toContain('[REDACTED_JWT]');
    expect(out.text).toContain('[REDACTED_BEARER]');
  });

  test('detects compaction only from the newest user segment', () => {
    expect(isCompactionRequest([
      '[用户]\nCONTEXT CHECKPOINT COMPACTION summary request',
      '[助手]\n旧压缩结果留在历史里',
      '[用户]\n请继续完成测试并汇报结果',
    ])).toBe(false);
    expect(isCompactionRequest([
      '[用户]\n先做一个真实改动',
      '[用户]\nYou are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary.',
    ])).toBe(true);
  });

  test('folds older turns into a lossless checkpoint within byte budget', () => {
    const parts = [];
    for (let i = 0; i < 12; i++) parts.push(`[用户]\n第 ${i} 轮任务：${'上下文记录 '.repeat(60)}`);
    parts.push('[用户]\n最后一轮真实任务：请运行完整测试并给出结论');
    const r = foldPromptParts(parts, { MAX_PROMPT_BYTES: 12_000, RETAIN_BYTES: 4_000, MAX_ARCHIVE_BYTES: 6_000 });
    expect(r.folded).toBe(true);
    expect(r.parts[0]).toContain('<pirten-bridge-checkpoint>');
    expect(r.parts[r.parts.length - 1]).toContain('最后一轮真实任务');
    expect(r.totalBytes).toBeLessThanOrEqual(16_000);
    expect(r.omitted).toBeGreaterThan(0);
    expect(CONTINUITY_DEFAULTS.MAX_PROMPT_BYTES).toBeLessThan(196_608);
  });

  test('classifies all Pirten upstream limits consistently', () => {
    expect(classifyUpstreamLimit('HTTP 429 Too Many Requests').kind).toBe('rate_429');
    expect(classifyUpstreamLimit('403 账号通过率暂停').kind).toBe('suspend_403');
    expect(classifyUpstreamLimit('当前单轮完整请求不能超过 196608 字节').kind).toBe('request_too_large');
    expect(classifyUpstreamLimit('当前会话上下文已接近 250K 上限').kind).toBe('context_limit');
    expect(classifyUpstreamLimit('本会话累计调用已达 100 次上限').kind).toBe('call_limit');
    expect(classifyUpstreamLimit('当前会话已达 90 轮上限').kind).toBe('turn_limit');
    expect(classifyUpstreamLimit('普通下游错误')).toBeNull();
  });

  test('derives stable deterministic aliases without exposing the seed', () => {
    expect(deriveAlias('session-a', 3)).toBe(deriveAlias('session-a', 3));
    expect(deriveAlias('session-a', 3)).not.toBe(deriveAlias('session-a', 4));
    expect(deriveAlias('session-a', 3)).toMatch(/^pb-[a-f0-9]{8}-3$/);
    expect(fnv1aHex('abc')).toHaveLength(8);
  });
});
