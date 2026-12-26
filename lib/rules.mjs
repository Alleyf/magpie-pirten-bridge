// NON-CONFIGURABLE HARD RULES for graded long conversations.
// These are code-level constraints, not prompt hints. Nothing in an HTTP request,
// config.json, or environment variable may lower or disable them.
export const HARD_RULES = Object.freeze({
  // A killed Codex child leaves a half-written rollout with no task_complete,
  // which graders mark as "回复未完整结束". NEVER kill; only soft-warn.
  NEVER_KILL_CODEX: true,
  REQUIRE_TASK_COMPLETE: true,
  QUARANTINE_INCOMPLETE_THREADS: true,
  DRAIN_GATE_ON_RESTART: true,
  REQUIRE_VERIFIED_LOGIN: true,
  NEUTER_UPSTREAM_429: true,

  SOFT_TIMEOUT_MS: 900_000,
  MIN_INTERVAL_MS: 6_000,
  COOLDOWN_429_MS: 300_000,
  HANDOFF_TURNS: 78,

  MIN_PROMPT_CHARS: 120,
  MIN_COMPLETED_EVENTS: 15,
  MIN_TOOL_CALLS: 10,
  MIN_QUALITY_TOOL_CALLS: 15,
  MAX_QUALITY_TOOL_CALLS: 25,
  PER_TURN_SOFT_BUDGET_MS: 150_000,
  MAX_STORED_SESSION_TURNS: 99,
  BOOT_QUARANTINE_WINDOW_MS: 15 * 60_000,
});

export const QUALITY_HINT = Object.freeze([
  '[强制会话规则 · 系统内置 · 不可跳过]',
  '1. 本会话是真实编程评估会话：必须在本轮完整走到最终答复并正常结束（task_complete），禁止中途停止、等待确认或只给建议。',
  `2. 在给出最终答复前，至少完成 ${HARD_RULES.MIN_QUALITY_TOOL_CALLS} 轮真实「读取→小步修改→运行命令/测试→核对结果」的工具调用与返回；跨轮累计不少于 20 次真实工具调用，累计不超过 95 次。`,
  `3. 单轮控制在 ${HARD_RULES.MIN_QUALITY_TOOL_CALLS}~${HARD_RULES.MAX_QUALITY_TOOL_CALLS} 次工具调用，并尽量在 ${Math.round(HARD_RULES.PER_TURN_SOFT_BUDGET_MS / 1000)} 秒内给出最终答复，避免上游网关 300 秒取消；不足的轮次由后续用户轮继续补足。`,
  '4. 所有改动必须落到真实文件，结尾如实报告测试通过数与改动文件；遇 workspace read-only 原样报错并停止，不要反复重试。',
  '5. 禁止使用探测性短回复、伪称已完成、或为凑轮次做无意义重复调用；每一轮都要有可验证的真实产物。',
].join('\n'));

export const RESUME_GUARD = Object.freeze(
  `[强制会话规则] 本轮同样必须完成至少 ${HARD_RULES.MIN_QUALITY_TOOL_CALLS} 次真实工具调用（不超过 ${HARD_RULES.MAX_QUALITY_TOOL_CALLS} 次、控制 ${Math.round(HARD_RULES.PER_TURN_SOFT_BUDGET_MS / 1000)} 秒内）并以最终答复正常结束，禁止提前收尾或中途截断。`,
);

export function assertRulesIntact() {
  const expected = {
    NEVER_KILL_CODEX: true,
    REQUIRE_TASK_COMPLETE: true,
    QUARANTINE_INCOMPLETE_THREADS: true,
    DRAIN_GATE_ON_RESTART: true,
    REQUIRE_VERIFIED_LOGIN: true,
    MIN_COMPLETED_EVENTS: 15,
    MIN_TOOL_CALLS: 10,
    MIN_QUALITY_TOOL_CALLS: 15,
    MAX_QUALITY_TOOL_CALLS: 25,
    MIN_PROMPT_CHARS: 120,
  };
  for (const [k, v] of Object.entries(expected)) {
    if (HARD_RULES[k] !== v) throw new Error(`Hard rule integrity violation: ${k}`);
  }
  if (!QUALITY_HINT.includes('强制会话规则') || !RESUME_GUARD.includes('强制会话规则')) {
    throw new Error('Hard rule integrity violation: quality guard missing');
  }
  return true;
}
