/* 诗歌库：主日周报 · 按需加载器
 * 周报的排版 / 界面代码（bulletin-core.js、bulletin.js、bulletin.css，合计约 1000 行）不再随首页一起加载：
 *  - 点「主日周报」按钮（或网址带 ?bulletin=1 / #bulletin）时才载入；
 *  - 首页加载完、浏览器空闲后会悄悄预载一次，所以点开时通常已经就绪；
 *  - 手指按下按钮的瞬间也会提前开始载入。
 * 载入完成后 bulletin.js 会用真正的 window.BL 替换这里的占位对象。
 */
(function () {
  'use strict';
  const V = '20261217';
  let loading = null;

  function css(href) {
    return new Promise(ok => {
      if (document.querySelector('link[data-bl]')) return ok();
      const l = document.createElement('link');
      l.rel = 'stylesheet'; l.href = href + '?v=' + V; l.dataset.bl = '1';
      l.onload = l.onerror = () => ok();   // 样式失败不挡功能
      document.head.appendChild(l);
    });
  }
  function js(src) {
    return new Promise((ok, no) => {
      const s = document.createElement('script');
      s.src = src + '?v=' + V; s.async = false;
      s.onload = () => ok();
      s.onerror = () => no(new Error('load ' + src));
      document.head.appendChild(s);
    });
  }
  function load() {
    if (window.BL && window.BL._real) return Promise.resolve();
    if (loading) return loading;
    // 样式和核心脚本同时下载；bulletin.js 依赖 core，所以按顺序执行
    loading = Promise.all([css('bulletin.css'), js('bulletin-core.js').then(() => js('bulletin.js'))])
      .then(() => {})
      .catch(e => { loading = null; throw e; });
    return loading;
  }

  window.BL = {
    async open() {
      try { await load(); }
      catch (e) { try { showToast('主日周报加载失败，请检查网络后重试', 3500); } catch (_) { /* 忽略 */ } return; }
      return window.BL.open();   // 此时 window.BL 已是 bulletin.js 里的真实对象
    },
    preload: load,
  };

  // 网址直达：只负责载入，bulletin.js 自己会在载入后打开
  if (/[?&]bulletin=1/.test(location.search) || location.hash === '#bulletin') load().catch(() => {});

  // 空闲时预载
  const idle = window.requestIdleCallback || (f => setTimeout(f, 2500));
  function arm() { idle(() => { if (navigator.onLine !== false) load().catch(() => {}); }, { timeout: 8000 }); }
  if (document.readyState === 'complete') arm(); else window.addEventListener('load', arm, { once: true });

  // 手指按下按钮时提前开始
  document.addEventListener('pointerdown', e => { if (e.target.closest && e.target.closest('#blOpenBtn')) load().catch(() => {}); }, { passive: true, capture: true });
})();
