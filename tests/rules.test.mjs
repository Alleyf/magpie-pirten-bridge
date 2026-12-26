import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { HARD_RULES, QUALITY_HINT, RESUME_GUARD, assertRulesIntact } from '../lib/rules.mjs';

const ROOT = join(import.meta.dir, '..');

describe('hard grading rules', () => {
  test('rules are frozen and intact', () => {
    expect(Object.isFrozen(HARD_RULES)).toBe(true);
    expect(Object.isFrozen(QUALITY_HINT)).toBe(true);
    expect(Object.isFrozen(RESUME_GUARD)).toBe(true);
    expect(assertRulesIntact()).toBe(true);
  });

  test('mandatory constraints cannot be relaxed', () => {
    expect(HARD_RULES.NEVER_KILL_CODEX).toBe(true);
    expect(HARD_RULES.REQUIRE_TASK_COMPLETE).toBe(true);
    expect(HARD_RULES.QUARANTINE_INCOMPLETE_THREADS).toBe(true);
    expect(HARD_RULES.DRAIN_GATE_ON_RESTART).toBe(true);
    expect(HARD_RULES.REQUIRE_VERIFIED_LOGIN).toBe(true);
    expect(HARD_RULES.MIN_COMPLETED_EVENTS).toBeGreaterThanOrEqual(15);
    expect(HARD_RULES.MIN_TOOL_CALLS).toBeGreaterThanOrEqual(10);
    expect(HARD_RULES.MIN_QUALITY_TOOL_CALLS).toBeGreaterThanOrEqual(15);
    expect(HARD_RULES.MIN_PROMPT_CHARS).toBeGreaterThanOrEqual(120);
  });

  test('both fresh and resumed prompts carry non-skippable quality rules', () => {
    expect(QUALITY_HINT).toContain('强制会话规则');
    expect(QUALITY_HINT).toContain('task_complete');
    expect(QUALITY_HINT).toContain(String(HARD_RULES.MIN_QUALITY_TOOL_CALLS));
    expect(RESUME_GUARD).toContain('强制会话规则');
    expect(RESUME_GUARD).toContain(String(HARD_RULES.MIN_QUALITY_TOOL_CALLS));
  });

  test('no API key or personal machine path is embedded in published sources', () => {
    const files = [];
    const walk = (dir) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory() && e.name === 'tests') continue; // test fixtures contain sentinel strings
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(m?js|html|css|json|md)$/.test(e.name) && e.name !== 'package-lock.json') files.push(p);
      }
    };
    walk(ROOT);
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const s = readFileSync(f, 'utf8');
      expect(s).not.toMatch(/sk-[A-Za-z0-9]{32,}/);
      expect(s).not.toContain('C:/Users/30355');
      expect(s).not.toContain('C:\\Users\\30355');
      expect(s).not.toContain('A:/sofawares');
    }
  });
});
