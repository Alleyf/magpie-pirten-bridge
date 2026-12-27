const $ = (id) => document.getElementById(id);
// Magpie embeds this page in a sandboxed iframe with an opaque origin (Origin: null).
// The per-server token authorizes local settings/login calls from that frame.
const TOKEN = document.querySelector('meta[name="bridge-token"]')?.content || '';
const headers = (extra = {}) => ({ ...extra, 'x-bridge-token': TOKEN });
const setMsg = (id, text, kind = '') => {
  const el = $(id);
  el.textContent = text;
  el.className = 'msg ' + kind;
};

function renderAuth(d, health) {
  const badge = $('auth-badge');
  badge.textContent = d.authenticated ? '已登录' : '未登录 · 请先人工登录';
  badge.className = 'badge ' + (d.authenticated ? 'ok' : 'err');
  $('credential-info').textContent = d.authenticated
    ? `当前密钥 ${d.keyHint || '(环境变量)'} · 凭据来源 ${d.source === 'manual-login' ? '人工登录' : '环境变量'} · 加密 ${d.encryption || '—'} · 可用模型 ${d.models.length || 1} 个 · 登录时间 ${d.loggedInAt || '—'}`
    : '尚未保存任何 API Key；插件源码与配置文件中不含密钥。';
  if (health?.settings) {
    $('base-url').value = health.settings.baseUrl || '';
    $('model').value = health.settings.model || '';
    $('console-url').value = health.settings.consoleUrl || '';
    $('codex-cli').value = health.settings.codexCli || '';
    $('node-bin').value = health.settings.nodeBin || '';
    $('codex-home').value = health.settings.codexHome || '';
    $('cwd').value = health.settings.cwd || '';
  }
  if (health) {
    $('diag').textContent = [
      `版本 v${health.version} · 协议 ${health.protocol} · 仅监听 ${(health.listen_ports?.length ? health.listen_ports : [health.settings?.port]).map((p) => `127.0.0.1:${p}`).join(', ')}`,
      `Codex CLI: ${health.settings?.codexCli || '未发现'} (${health.settings?.codexSource || 'missing'})`,
      `活跃运行 ${health.active_runs} · 完成 ${health.completed_runs} · 残缺隔离 ${health.incomplete_runs}/${health.quarantined} · 会话 ${health.sessions}`,
      `冷却 ${health.cooldown_sec}s${health.cooldown_reason ? ` (${health.cooldown_reason})` : ''} · 硬规则完整性 ${health.rules_intact ? 'OK' : 'FAILED'}`,
    ].join('\n');
    const C = health.continuity;
    if (C) {
      const s = C.stats || {};
      $('continuity').innerHTML = [
        `无损 JSON 检查点折叠：早期对话按原文序列化，不摘要不改写；UTF-8 预算 ${C.defaults?.MAX_PROMPT_BYTES || 150000} 字节（低于上游 196608 字节上限）`,
        `出站密钥脱敏：sk-/JWT/PEM/PAT/Bearer 等模式在拼装 prompt 前本地替换，不修改本地凭据`,
        `压缩请求本地拦截：识别 compaction 请求直接返回 400，不消耗 Pirten 调用次数`,
        `超限自动交接：100 次调用 / 250K 上下文 / 403 通过率暂停 / 429 限流分别触发新会话交接或熔断冷却`,
        `${R_HANDOFF(C)} 轮主动交接 + 确定性会话别名派生（仅日志显示派生别名，不记录原始会话 ID）`,
      ].map((x) => `<li>${x}</li>`).join('');
      $('continuity-diag').textContent = [
        `折叠 ${s.folded || 0} 次（归档 ${s.archivedSegments || 0} 段 / 预算裁剪 ${s.omittedSegments || 0} 段）· 脱敏命中 ${s.redactions || 0} 次`,
        `压缩拦截 ${s.compactionBlocked || 0} 次 · 主动/超限交接 ${s.handoffs || 0} 次 · 上限处置 ${s.limitHandled || 0} 次`,
        `当前派生别名 ${C.currentAlias || '—'} · 能力 ${(C.capabilities || []).length} 项`,
      ].join('\n');
    } else {
      $('continuity').innerHTML = '<li>当前宿主进程仍运行旧版服务；在 Magpie 插件页点「保存」或重启 Magpie 后，本面板将自动显示融合保护状态。</li>';
      $('continuity-diag').textContent = '等待插件重载…';
    }
  }
}

function R_HANDOFF(C) {
  return C?.defaults?.HANDOFF_TURNS || 78;
}

async function refresh() {
  try {
    const [auth, health, rules] = await Promise.all([
      fetch('/_pirten-bridge/auth/status').then((r) => r.json()),
      fetch('/_pirten-bridge/health').then((r) => r.json()),
      fetch('/_pirten-bridge/rules').then((r) => r.json()),
    ]);
    $('version').textContent = 'v' + health.version;
    renderAuth(auth, health);
    const R = rules.rules;
    $('rules').innerHTML = [
      `禁止杀掉 Codex 子进程；超时只告警，必须自然到达 task_complete（${R.NEVER_KILL_CODEX && R.REQUIRE_TASK_COMPLETE ? '强制' : '异常'}）`,
      `stdout 或磁盘 rollout 缺少 task_complete 的运行一律拒绝并隔离线程，永不 resume（min events ${R.MIN_COMPLETED_EVENTS} / tools ${R.MIN_TOOL_CALLS}）`,
      `每轮注入强制会话规则：至少 ${R.MIN_QUALITY_TOOL_CALLS} 次真实工具调用，单轮 ${R.MIN_QUALITY_TOOL_CALLS}~${R.MAX_QUALITY_TOOL_CALLS} 次、${Math.round(R.PER_TURN_SOFT_BUDGET_MS / 1000)} 秒内收尾；跨轮累计 ≥20 次`,
      `拒绝小于 ${R.MIN_PROMPT_CHARS} 字的探测性短提示，防止产生「助手回复轮数不足」判卷记录`,
      `重启 drain 门禁（active_runs=0 才允许重启）+ ${R.HANDOFF_TURNS} 轮交接 + 429 熔断 ${Math.round(R.COOLDOWN_429_MS / 1000)}s`,
      `必须人工登录并校验 API Key；密钥不写入源码、配置或日志（Windows DPAPI / 0600 私有文件）`,
    ].map((x) => `<li>${x}</li>`).join('');
  } catch (e) {
    setMsg('login-msg', '无法连接本地服务：' + e.message, 'err');
  }
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg('login-msg', '正在向 Pirten 校验 API Key…');
  try {
    const res = await fetch('/_pirten-bridge/auth/login', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        apiKey: $('api-key').value.trim(),
        baseUrl: $('base-url').value.trim(),
        model: $('model').value.trim(),
        consoleUrl: $('console-url').value.trim(),
      }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d?.error?.message || `HTTP ${res.status}`);
    $('api-key').value = '';
    setMsg('login-msg', `登录成功：${d.keyHint}（${d.encryption === 'dpapi' ? 'DPAPI 加密' : '私有文件'}），可用模型 ${d.models.length} 个。`, 'ok');
    await refresh();
  } catch (err) {
    setMsg('login-msg', '登录失败：' + err.message, 'err');
  }
});

$('logout').addEventListener('click', async () => {
  try {
    const res = await fetch('/_pirten-bridge/auth/logout', { method: 'DELETE', headers: headers() });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    setMsg('login-msg', '已清除本机保存的凭据。', 'ok');
    await refresh();
  } catch (err) {
    setMsg('login-msg', '退出失败：' + err.message, 'err');
  }
});

$('open-console').addEventListener('click', () => {
  const url = $('console-url').value.trim();
  if (!/^https?:\/\//i.test(url)) {
    setMsg('login-msg', '请先填写你获取 API Key 的 Pirten 控制台地址，再点击打开。', 'err');
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
});

$('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg('settings-msg', '保存中…');
  try {
    const res = await fetch('/_pirten-bridge/settings', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        codexCli: $('codex-cli').value.trim(),
        nodeBin: $('node-bin').value.trim(),
        codexHome: $('codex-home').value.trim(),
        cwd: $('cwd').value.trim(),
      }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d?.error?.message || `HTTP ${res.status}`);
    setMsg('settings-msg', '已保存环境设置（端口变更需重启插件生效）。', 'ok');
    await refresh();
  } catch (err) {
    setMsg('settings-msg', '保存失败：' + err.message, 'err');
  }
});

refresh();
