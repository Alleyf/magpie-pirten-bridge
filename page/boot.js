// Magpie host pages are sandboxed iframes that cannot fetch directly.
// Navigate this frame to the loopback login/settings service (or the Magpie Web
// service proxy when provided), following the standard Magpie plugin-page pattern.
(async () => {
  const DEFAULT_PORT = 4399;
  let theme = '';
  let lang = 'zh';
  let port = DEFAULT_PORT;
  try {
    const ready = await window.magpie?.ready;
    if (typeof ready?.dark === 'boolean') theme = ready.dark ? 'dark' : 'light';
    if (typeof ready?.lang === 'string' && ready.lang) lang = ready.lang;
  } catch {}
  try {
    const options = await window.magpie?.options?.get?.();
    const value = Number(options?.port);
    if (Number.isInteger(value) && value > 0 && value < 65536) port = value;
  } catch {}
  let service = null;
  try {
    const value = window.magpie?.service;
    if (typeof value === 'string') {
      const url = new URL(value, location.href);
      if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) service = url;
    }
  } catch {}
  const message = document.getElementById('message');
  const retry = document.getElementById('retry');
  if (!service) {
    const host = String(location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    const local = host === '' || host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1';
    if (!local) {
      message.textContent = '请在运行 Magpie 的桌面端打开插件页面，或使用支持插件服务代理的 Magpie Web。';
      return;
    }
    service = new URL(`http://127.0.0.1:${port}/`);
  }
  if (!service.pathname.endsWith('/')) service.pathname += '/';
  if (theme) service.searchParams.set('theme', theme);
  service.searchParams.set('lang', lang);
  service.searchParams.set('uiOrigin', service.origin);
  let attempts = 0;
  const connect = () => {
    attempts += 1;
    setTimeout(() => {
      try { location.replace(service.href); } catch {}
      if (attempts < 3) connect();
    }, 300 * attempts);
  };
  retry?.addEventListener('click', () => { attempts = 0; connect(); });
  connect();
})();
