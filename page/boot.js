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
  const chinese = /^zh(?:-|$)/i.test(lang);
  document.documentElement.lang = chinese ? 'zh' : 'en';
  document.title = chinese ? 'Pirten 桥接登录与设置' : 'Pirten Bridge sign-in';
  const heading = document.getElementById('heading');
  if (heading) heading.textContent = document.title;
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
  const connectingText = chinese ? '正在连接本地登录服务…' : 'Connecting to the local sign-in service…';
  if (message) message.textContent = connectingText;
  if (retry) retry.textContent = chinese ? '重试' : 'Retry';
  if (!service) {
    const host = String(location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    const local = host === '' || host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1';
    if (!local) {
      if (message) message.textContent = chinese
        ? '请在运行 Magpie 的桌面端打开插件页面，或使用支持插件服务代理的 Magpie Web。'
        : 'Open this page on the Magpie desktop, or use Magpie Web with plugin service proxy support.';
      return;
    }
    service = new URL(`http://127.0.0.1:${port}/`);
  }
  if (!service.pathname.endsWith('/')) service.pathname += '/';
  if (theme) service.searchParams.set('theme', theme);
  service.searchParams.set('lang', lang);
  // An opaque frame cannot use connect-src 'self'; the service validates this
  // concrete origin before including it in the page's CSP allow-list.
  service.searchParams.set('uiOrigin', service.origin);
  let attempts = 0;
  const connect = () => {
    attempts += 1;
    // WebKit can leave this document alive when navigation is refused.
    // A successful navigation destroys this document and its pending timer.
    setTimeout(() => {
      if (attempts < 3) connect();
      else {
        if (message) message.textContent = chinese
          ? '未能打开本地登录服务。请确认插件服务已启动，然后点击“重试”。'
          : 'Could not open the local sign-in service. Make sure the plugin service is running, then select Retry.';
        if (retry) retry.hidden = false;
      }
    }, 3000);
    try { location.replace(service.href); } catch {}
  };
  retry?.addEventListener('click', () => {
    attempts = 0;
    retry.hidden = true;
    if (message) message.textContent = connectingText;
    connect();
  });
  connect();
})();
