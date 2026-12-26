// Magpie host pages are sandboxed iframes that cannot fetch directly.
// Navigate this frame to the loopback login/settings service (or the Magpie Web
// service proxy when provided). Host option port and saved service port can
// diverge, so try the declared port plus known local ports in order, with a
// timeout on host API reads so the page never hangs on "connecting".
(async () => {
  const DEFAULT_PORT = 4399;
  const FALLBACK_PORTS = [4399, 4499];
  const HOST_TIMEOUT_MS = 1500;
  const NAV_TIMEOUT_MS = 2500;
  const withTimeout = (p, ms) => Promise.race([
    Promise.resolve(p).catch(() => undefined),
    new Promise((r) => setTimeout(() => r(undefined), ms)),
  ]);

  let theme = '';
  let lang = 'zh';
  let port = DEFAULT_PORT;
  try {
    const ready = await withTimeout(window.magpie?.ready, HOST_TIMEOUT_MS);
    if (typeof ready?.dark === 'boolean') theme = ready.dark ? 'dark' : 'light';
    if (typeof ready?.lang === 'string' && ready.lang) lang = ready.lang;
  } catch {}
  const chinese = /^zh(?:-|$)/i.test(lang);
  document.documentElement.lang = chinese ? 'zh' : 'en';
  document.title = chinese ? 'Pirten 桥接登录与设置' : 'Pirten Bridge sign-in';
  const heading = document.getElementById('heading');
  if (heading) heading.textContent = document.title;
  try {
    const options = await withTimeout(window.magpie?.options?.get?.(), HOST_TIMEOUT_MS);
    const value = Number(options?.port);
    if (Number.isInteger(value) && value > 0 && value < 65536) port = value;
  } catch {}

  const message = document.getElementById('message');
  const retry = document.getElementById('retry');
  const connectingText = chinese ? '正在连接本地登录服务…' : 'Connecting to the local sign-in service…';
  if (message) message.textContent = connectingText;
  if (retry) retry.textContent = chinese ? '重试' : 'Retry';

  const candidates = [];
  const addCandidate = (url) => {
    try {
      if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
          && !candidates.some((u) => u.href === url.href)) candidates.push(url);
    } catch {}
  };

  let service = null;
  try {
    const value = window.magpie?.service;
    if (typeof value === 'string') service = new URL(value, location.href);
  } catch {}
  if (service) {
    if (!service.pathname.endsWith('/')) service.pathname += '/';
    addCandidate(service);
  } else {
    const host = String(location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    const local = host === '' || host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1';
    if (!local) {
      if (message) message.textContent = chinese
        ? '请在运行 Magpie 的桌面端打开插件页面，或使用支持插件服务代理的 Magpie Web。'
        : 'Open this page on the Magpie desktop, or use Magpie Web with plugin service proxy support.';
      return;
    }
    for (const p of [port, ...FALLBACK_PORTS]) addCandidate(new URL(`http://127.0.0.1:${p}/`));
  }

  const decorate = (url) => {
    const target = new URL(url.href);
    if (!target.pathname.endsWith('/')) target.pathname += '/';
    if (theme) target.searchParams.set('theme', theme);
    target.searchParams.set('lang', lang);
    // An opaque frame cannot use connect-src 'self'; pass the concrete host
    // origin when available, otherwise the service allows its own loopback origins.
    try {
      const current = new URL(location.href);
      if ((current.protocol === 'http:' || current.protocol === 'https:')
          && !current.username && !current.password) {
        target.searchParams.set('uiOrigin', current.origin);
      }
    } catch {}
    return target;
  };

  const connect = (index = 0) => {
    if (index >= candidates.length) {
      if (message) message.textContent = chinese
        ? '未能打开本地登录服务。请确认插件服务已启动（默认端口 4399，或在 config.json 中设置的端口），然后点击“重试”。'
        : 'Could not open the local sign-in service. Make sure the plugin service is running (port 4399 or the port in config.json), then select Retry.';
      if (retry) retry.hidden = false;
      return;
    }
    const target = decorate(candidates[index]);
    // WebKit can leave this document alive when navigation is refused.
    // A successful navigation destroys this document and its pending timer.
    setTimeout(() => connect(index + 1), NAV_TIMEOUT_MS);
    try { location.replace(target.href); } catch {}
  };

  retry?.addEventListener('click', () => {
    retry.hidden = true;
    if (message) message.textContent = connectingText;
    connect();
  });
  connect();
})();
