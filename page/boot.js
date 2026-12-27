// 带路页：把 magpie 窗口里的这个沙箱框架导航到本插件的本地登录/设置服务。
// Magpie 插件页的 CSP 为 connect-src 'none'，唯一可行的联网动作就是把自己
// 导航到别处；必须直接跳，不能先 fetch 探测。端口与 package.json 的
// magpie.page.service / options.port、以及服务端监听端口一致。
// 服务侧同时绑定声明端口与配置端口，因此这里只需直达 options.port。
(async () => {
  const DEFAULT_PORT = 4399;
  let theme = '';
  let lang = 'zh';
  let port = DEFAULT_PORT;
  let service = '';

  // 握手要快：桥接不在（比如直接以浏览器打开）时不要卡在等待上。
  try {
    const ready = await Promise.race([
      Promise.resolve(window.magpie?.ready).catch(() => null),
      new Promise((r) => setTimeout(() => r(null), 1200)),
    ]);
    if (ready) {
      if (typeof ready.dark === 'boolean') theme = ready.dark ? 'dark' : 'light';
      if (typeof ready.lang === 'string' && ready.lang) lang = ready.lang;
    }
  } catch {}
  const chinese = /^zh(?:-|$)/i.test(lang);
  document.documentElement.lang = chinese ? 'zh' : 'en';
  document.title = chinese ? 'Pirten 桥接登录与设置' : 'Pirten Bridge sign-in';
  const heading = document.getElementById('heading');
  if (heading) heading.textContent = document.title;

  // Magpie Web 从另一台电脑打开时给出 magpie.service 代理地址；桌面端为 ""。
  try {
    const s = window.magpie?.service;
    if (typeof s === 'string' && /^https?:\/\//.test(s)) service = s;
  } catch {}
  try {
    const o = await Promise.race([
      Promise.resolve(window.magpie?.options?.get?.()).catch(() => null),
      new Promise((r) => setTimeout(() => r(null), 1500)),
    ]);
    if (o && Number.isFinite(Number(o.port)) && Number(o.port) > 0) port = Number(o.port);
  } catch {}

  const message = document.getElementById('message');
  const retry = document.getElementById('retry');
  const connectingText = chinese ? '正在连接本地登录服务…' : 'Connecting to the local sign-in service…';
  if (message) message.textContent = connectingText;
  if (retry) {
    retry.textContent = chinese ? '重试' : 'Retry';
    retry.addEventListener('click', () => location.reload());
  }

  // WebKit 在目标不可达时不报错：跳转失败也当没事，页面会永远停在「连接中」。
  // 5 秒后这份文档还活着，说明没跳成，换成能点重试的提示。
  function armTimeout() {
    setTimeout(() => {
      if (!message) return;
      message.textContent = chinese
        ? `未能打开本地登录服务（127.0.0.1:${port}）。服务会自动避开占用端口并更新清单；请在 Magpie 插件页点“保存”或重启 Magpie，然后点击“重试”。`
        : `Could not open the local sign-in service (127.0.0.1:${port}). The service auto-selects a free port; save or restart Magpie, then select Retry.`;
      if (retry) retry.hidden = false;
    }, 5000);
  }

  const q = new URLSearchParams();
  if (theme) q.set('theme', theme);
  q.set('lang', lang);

  if (service) {
    armTimeout();
    location.replace(service + (service.includes('?') ? '&' : '?') + q.toString());
    return;
  }

  const host = String(location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  const local = host === '' || host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1';
  if (!local) {
    if (message) message.textContent = chinese
      ? '请在运行 Magpie 的桌面端打开插件页面，或使用支持插件服务代理的 Magpie Web。'
      : 'Open this page on the Magpie desktop, or use Magpie Web with plugin service proxy support.';
    return;
  }
  armTimeout();
  location.replace(`http://127.0.0.1:${port}/?${q.toString()}`);
})();
