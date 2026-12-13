/* 诗歌库：主日周报（预览 + PDF 导出）
 * 排版、数据映射、拼版都在 bulletin-core.js（window.BLCore）；这里只负责界面、读取数据、生成 PDF。
 * 只读：从 church_app_state 读 schedule_data / song_data / sermon_* / church_site，从不回写排班。
 * 晚餐服侍 / 主理：另从「管理系统」的云端（app_settings 表：dinner_settings / rota_settings / worship_data）读取，同样只读。
 * 加载：由 bulletin-loader.js 按需载入；打开时先用上次的缓存立刻出预览，再并行读取两处云端、读到后原地刷新；LOGO 在后台加载，不阻塞首屏。
 * 手动补充只存在本机（localStorage），并随周报快照保存；历史快照也只存在本机，可导出为 JSON。
 * jsPDF 沿用 export-pdf.js 的同一个 CDN 地址（sw.js 已预缓存，离线也能导出）；中文用 Canvas 画成图片，不需要内嵌字体。
 * 歌谱附页：本周每首有谱图的歌占一页，谱图在后台逐张载入（跨域 fetch），载入完成后只重画预览；PDF 导出前会等它们载完。
 * 界面：数据检查是顶部可关闭的通知；本周 / 下周只展开缺失项，其余收起；打印模式在预览卡片里用下拉选择。
 * 入口：window.BL.open()；网址加 ?bulletin=1 或 #bulletin 直接打开。
 */
(function () {
  'use strict';
  const C = window.BLCore;
  if (!C) { console.error('bulletin-core.js 未加载'); return; }

  const JSPDF_URL = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
  const PDF_SCALE = 3.5;          // 输出分辨率：3.5 px/pt ≈ 252 dpi，打印清晰，手机内存也够
  const PREVIEW_SCALE = 1.6;
  const LS_EDITS = 'sonlibBulletinEdits:v1';
  const LS_SNAPS = 'sonlibBulletinSnapshots:v1';
  const LS_CACHE = 'sonlibBulletinStateCache:v1';
  const LS_PREF = 'sonlibBulletinPref:v1';
  const MAX_SNAPS = 30;
  const STATE_COLS = 'schedule_data,song_data,sermon_by_date,sermon_passages_by_date,sermon_themes_by_date,rotation_config,church_site';
  // 管理系统（教会管理系统）的云端：晚餐服侍 / 主理轮值 / 排班里的主理。anon key 本来就在管理系统网页里公开使用，只读
  const MGMT_URL = 'https://wvkijssxafojelbgjocb.supabase.co';
  const MGMT_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Ind2a2lqc3N4YWZvamVsYmdqb2NiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODE5NjUwODksImV4cCI6MjA5NzU0MTA4OX0.6et5UayBT7LXUAR2w73SaWR1s7j0UajC_QnbkmHRCPQ';
  const LS_MGMT = 'sonlibBulletinMgmtCache:v1';
  const NET_TIMEOUT = 8000;
  const withTimeout = (p, ms) => new Promise((ok, no) => { const t = setTimeout(() => no(new Error('timeout')), ms); p.then(v => { clearTimeout(t); ok(v); }, e => { clearTimeout(t); no(e); }); });

  const $ = id => document.getElementById(id);
  const esc = s => (typeof escapeHtml === 'function' ? escapeHtml(s == null ? '' : s) : String(s == null ? '' : s).replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c])));
  const toast = (m, t) => { try { showToast(m, t); } catch (e) { console.warn(m); } };
  const diag = (e, w) => { try { slDiag(e, 'BL.' + w); } catch (_) { console.warn(w, e); } };
  const lsGet = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k) || 'null'); return v == null ? d : v; } catch (e) { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { diag(e, 'lsSet'); return false; } };

  const pref = Object.assign({ mode: 'flip', logo: 'logo', scores: true, font: C.DEFAULT_FONT }, lsGet(LS_PREF, {}));
  if (!C.MODES[pref.mode]) pref.mode = 'flip';
  if (!C.FONT_LEVELS[pref.font]) pref.font = C.DEFAULT_FONT;
  const ui = {
    built: false, date: C.currentSunday(), state: null, cloud: null, mgmt: null, stateFrom: '', mgmtFrom: '', stateAt: 0, loading: null,
    logoImg: null, logoUrl: '', logoFailed: false, snap: null, bulletin: null, fits: null,
    timer: 0, busy: false, result: null, gen: 0,
    scoreImgs: new Map(), scoreFail: {}, scoreLoading: {}, scoreTimer: 0, noticeOff: '', noticeSig: '', noticeN: 0, openMore: { thisWeek: false, nextWeek: false },
  };

  // ───────── 数据 ─────────
  function slimState(row) {
    const o = {};
    ['schedule_data', 'sermon_by_date', 'sermon_passages_by_date', 'sermon_themes_by_date', 'church_site'].forEach(k => { if (row && row[k] !== undefined) o[k] = row[k]; });
    const sd = row && row.song_data, s2 = {};
    // 歌谱附页要用：谱图地址一直保留；标记 / 涂改笔迹只留最近 12 周到未来 6 周（体积大，旧的周报不再需要）
    let lo = '0000-00-00', hi = '9999-99-99';
    try { const t = C.todayInTZ(); lo = C.addDays(t, -84); hi = C.addDays(t, 42); } catch (e) { diag(e, 'slim'); }
    if (sd && typeof sd === 'object') Object.keys(sd).forEach(k => {
      s2[k] = Array.isArray(sd[k]) ? sd[k].map(x => {
        const o = { title: x && x.title, teach: !!(x && x.teach) };
        if (x && typeof x.src === 'string' && /^https?:\/\//i.test(x.src)) o.src = x.src;
        if (o.src && x.marks && typeof x.marks === 'object' && Object.keys(x.marks).length && k >= lo && k <= hi) o.marks = x.marks;
        return o;
      }) : [];
    });
    o.song_data = s2;
    const rc = row && row.rotation_config;   // 排班表的轮流名单：只留主理 / 祷告两份（base + list）
    if (rc && typeof rc === 'object') {
      o.rotation_config = {};
      ['leader', 'prayer'].forEach(k => { const c = rc[k]; if (c && typeof c === 'object') o.rotation_config[k] = { base: c.base || '', list: Array.isArray(c.list) ? c.list.slice() : [] }; });
    }
    if (row && row.__test) o.__test = true;
    return o;
  }
  // 排班云端（诗歌库自己的 church_app_state）
  async function fetchCloud() {
    if (!(typeof initSupabaseClient === 'function' && initSupabaseClient() && navigator.onLine !== false)) return null;
    const r = await withTimeout(supabaseClient.from(SUPABASE_CONFIG.table).select(STATE_COLS).eq('id', SUPABASE_CONFIG.rowId).maybeSingle(), NET_TIMEOUT);
    if (r.error) { diag(r.error, 'load'); return null; }
    return r.data ? slimState(r.data) : null;
  }
  // 管理系统云端：只取周报要用的三项，并且瘦身（worship_data 只留每周的主理 / 祷告）
  async function fetchMgmt() {
    if (navigator.onLine === false) return null;
    const url = `${MGMT_URL}/rest/v1/app_settings?select=key,value&key=in.(dinner_settings,rota_settings,worship_data)`;
    const res = await withTimeout(fetch(url, { headers: { apikey: MGMT_KEY, Authorization: 'Bearer ' + MGMT_KEY } }), NET_TIMEOUT);
    if (!res.ok) throw new Error('mgmt ' + res.status);
    const rows = await res.json();
    const m = {}; (Array.isArray(rows) ? rows : []).forEach(x => { if (x && x.key) m[x.key] = x.value; });
    const hosts = {}, prayers = {};
    const wd = m.worship_data;
    if (wd && typeof wd === 'object') Object.keys(wd).forEach(d => {
      const h = wd[d] && wd[d].host, pr = wd[d] && wd[d].prayer;
      if (h && typeof h === 'string' && !/待填写/.test(h)) hosts[d] = h;
      if (pr && typeof pr === 'string' && !/待填写/.test(pr)) prayers[d] = pr;
    });
    return { dinner_settings: m.dinner_settings == null ? null : m.dinner_settings, rota_settings: m.rota_settings || {}, mgmt_host_by_date: hosts, mgmt_prayer_by_date: prayers };
  }
  // 排班里这一周没存谱图时，从诗歌库里找这首歌的第一张谱（页面自己的数据，不走网络）
  function resolveSrc(title) {
    try {
      const e = typeof findSongLibEntryByTitle === 'function' && findSongLibEntryByTitle(title);
      const k = e && Array.isArray(e.keys) && e.keys.find(x => x && typeof x.src === 'string' && /^https?:\/\//i.test(x.src));
      return k ? k.src : '';
    } catch (_) { return ''; }
  }
  function composeState() { ui.state = Object.assign({}, ui.cloud || {}, ui.mgmt || {}, { resolveSrc }); }
  // 先把本机缓存装进来（同步、几乎零耗时），让预览立刻出来；返回是否有缓存
  function primeFromCache() {
    if (ui.state) return true;
    const c = lsGet(LS_CACHE, null), m = lsGet(LS_MGMT, null);
    if (c && c.row) { ui.cloud = c.row; ui.stateFrom = 'cache:' + c.at; }
    if (m && m.row) ui.mgmt = m.row;
    if (c && c.row || m && m.row) { composeState(); ui.stateAt = 0; return true; }
    return false;
  }
  async function loadState(force) {
    if (ui.loading) return ui.loading;
    if (!force && ui.state && ui.stateAt && Date.now() - ui.stateAt < 60000) return true;
    ui.loading = (async () => {
      // 两处云端并行读取（以前是一处读完再读下一处）
      const [a, b] = await Promise.allSettled([fetchCloud(), fetchMgmt()]);
      let cloud = a.status === 'fulfilled' ? a.value : null, from = cloud ? 'cloud' : '';
      if (a.status === 'rejected') diag(a.reason, 'load');
      if (cloud) lsSet(LS_CACHE, { at: Date.now(), row: cloud });
      else { const c = lsGet(LS_CACHE, null); if (c && c.row) { cloud = c.row; from = 'cache:' + c.at; } }
      if (!cloud) {   // 最后用诗歌库已经读到的排班 / 歌单（没有讲道信息）
        try { cloud = slimState({ schedule_data: scheduleData, song_data: songData }); from = 'app'; } catch (e) { cloud = {}; from = 'none'; }
      }
      let mg = b.status === 'fulfilled' ? b.value : null;
      ui.mgmtFrom = mg ? 'cloud' : '';
      if (mg) lsSet(LS_MGMT, { at: Date.now(), row: mg });
      else { if (b.status === 'rejected') diag(b.reason, 'mgmt'); const m = lsGet(LS_MGMT, null); if (m && m.row) { mg = m.row; ui.mgmtFrom = 'cache:' + m.at; } }
      ui.cloud = cloud; ui.mgmt = mg; ui.stateFrom = from; ui.stateAt = Date.now();
      composeState();
      return true;
    })().finally(() => { ui.loading = null; });
    return ui.loading;
  }
  let logoKick = null;
  // 后台加载 LOGO：加载完成后只重画预览，不阻塞首屏
  function kickLogo() {
    if (logoKick) return logoKick;
    logoKick = loadLogo().then(() => { if (ui.built && !$('blOverlay').hidden && !ui.snap) refresh(false); }).catch(() => {}).finally(() => { logoKick = null; });
    return logoKick;
  }
  async function loadLogo() {
    const site = ui.state && ui.state.church_site;
    const url = site && typeof site.logoUrl === 'string' && /^https:\/\//i.test(site.logoUrl) ? site.logoUrl : '';
    if (url === ui.logoUrl && (ui.logoImg || ui.logoFailed)) return;
    ui.logoUrl = url; ui.logoImg = null; ui.logoFailed = !url;
    if (!url) return;
    try {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
      const res = await fetch(url, { mode: 'cors', signal: ctl.signal }); clearTimeout(t);
      if (!res.ok) throw new Error('logo ' + res.status);
      const blob = await res.blob();
      if (!/^image\//.test(blob.type)) throw new Error('logo type');
      const u = URL.createObjectURL(blob);
      ui.logoImg = await new Promise((ok, no) => { const im = new Image(); im.onload = () => ok(im); im.onerror = () => no(new Error('logo img')); im.src = u; });
    } catch (e) { ui.logoFailed = true; diag(e, 'logo'); }
  }

  function allEdits() { const o = lsGet(LS_EDITS, {}); return o && typeof o === 'object' ? o : {}; }
  function editsFor(d) { const o = allEdits()[d]; return o && typeof o === 'object' ? o : {}; }
  function setEdit(d, key, val) {
    const all = allEdits(); const cur = Object.assign({}, all[d] || {});
    if (val == null || String(val).trim() === '') delete cur[key]; else cur[key] = String(val);
    if (Object.keys(cur).length) all[d] = cur; else delete all[d];
    const keys = Object.keys(all).sort(); while (keys.length > 26) delete all[keys.shift()];   // 只保留最近半年
    lsSet(LS_EDITS, all);
  }
  function snaps() { const a = lsGet(LS_SNAPS, []); return Array.isArray(a) ? a.filter(C.validSnapshot) : []; }
  function saveSnap(b, mode) {
    const s = JSON.parse(JSON.stringify(b)); s.id = s.id || ('bl-' + Date.now().toString(36)); s.exportMode = mode;
    const list = [s].concat(snaps().filter(x => x.id !== s.id)).slice(0, MAX_SNAPS);
    if (!lsSet(LS_SNAPS, list)) toast('本机存储已满，历史快照没有保存', 4000);
    return s;
  }

  function current() {
    if (ui.snap) return ui.snap;
    const logoMode = pref.logo === 'logo' && ui.logoImg ? 'logo' : 'cross';
    return C.buildBulletin(ui.state || {}, ui.date, editsFor(ui.date), { logoMode, logoUrl: ui.logoUrl });
  }
  function assets(b) {
    const scores = {}; ui.scoreImgs.forEach((im, u) => { scores[u] = im; });
    return { logo: b.logo.mode === 'logo' && ui.logoImg && b.logo.url === ui.logoUrl ? ui.logoImg : null, scores, scoreFail: ui.scoreFail, fontLevel: pref.font };
  }
  const nScores = b => (pref.scores ? C.scoreItems(b).length : 0);
  // ───────── 歌谱图片（附页用）：后台逐张载入，载完只重画预览 ─────────
  async function loadScoreImg(src) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 25000);
    let blob;
    try {
      const res = await fetch(src, { mode: 'cors', signal: ctl.signal });
      if (!res.ok) throw new Error('score ' + res.status);
      blob = await res.blob();
    } finally { clearTimeout(t); }
    if (!/^image\//.test(blob.type)) throw new Error('score type');
    const u = URL.createObjectURL(blob);
    try {
      const im = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => no(new Error('score img')); i.src = u; });
      im._u = u; return im;
    } catch (e) { URL.revokeObjectURL(u); throw e; }
  }
  function kickScores(b) {
    C.scoreItems(b).map(x => x.s.src).filter((u, i, a) => a.indexOf(u) === i).forEach(u => {
      if (ui.scoreImgs.has(u) || ui.scoreFail[u] || ui.scoreLoading[u]) return;
      ui.scoreLoading[u] = loadScoreImg(u)
        .then(im => { ui.scoreImgs.set(u, im); while (ui.scoreImgs.size > 40) { const k = ui.scoreImgs.keys().next().value, old = ui.scoreImgs.get(k); ui.scoreImgs.delete(k); try { URL.revokeObjectURL(old._u); } catch (_) { /* 忽略 */ } } })
        .catch(e => { ui.scoreFail[u] = true; diag(e, 'score'); })
        .finally(() => { delete ui.scoreLoading[u]; clearTimeout(ui.scoreTimer); ui.scoreTimer = setTimeout(() => { if (ui.built && !$('blOverlay').hidden && !ui.busy) refresh(false); }, 120); });
    });
  }
  async function waitScores(b) {
    if (!nScores(b)) return;
    kickScores(b);
    await Promise.allSettled(C.scoreItems(b).map(x => ui.scoreLoading[x.s.src]).filter(Boolean));
  }
  const mkCanvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };

  // ───────── 界面 ─────────
  function build() {
    if (ui.built) return;
    ui.built = true;
    const ov = document.createElement('div');
    ov.className = 'bl-ov'; ov.id = 'blOverlay'; ov.hidden = true;
    ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true'); ov.setAttribute('aria-label', '主日周报');
    ov.innerHTML = `
<div class="bl-page">
  <div class="bl-top">
    <button type="button" class="bl-icon" onclick="BL.close()" aria-label="返回"><i class="ti ti-arrow-left"></i></button>
    <div class="bl-title">主日周报<small id="blSrc"></small></div>
    <span class="bl-testbadge" id="blTestBadge" hidden>测试数据</span>
    <button type="button" class="bl-icon bl-bell" id="blBell" onclick="BL.showNotice()" aria-label="查看数据检查提示" title="查看数据检查提示" hidden><i class="ti ti-bell-ringing"></i><span class="bl-dot" id="blBellN"></span></button>
    <button type="button" class="bl-icon" onclick="BL.reload()" aria-label="重新读取排班" title="重新读取排班"><i class="ti ti-refresh"></i></button>
  </div>
  <div id="blNotice"></div>
  <div id="blSnapBanner"></div>
  <div class="bl-body">
    <div class="bl-col">
      <section class="bl-card">
        <div class="bl-h"><i class="ti ti-calendar"></i>主日日期</div>
        <div class="bl-daterow">
          <input type="date" id="blDate" class="bl-input" aria-label="主日日期">
          <div class="bl-chips" id="blDateChips"></div>
        </div>
        <div class="bl-sub" id="blDateInfo"></div>
      </section>
      <section class="bl-card"><div class="bl-h"><i class="ti ti-book"></i>本周信息<small>只显示缺失的项目，其余已自动读取、收在下面（手动补充只用于本周报，不会改动排班）</small></div><div id="blFieldsThis"></div></section>
      <section class="bl-card"><div class="bl-h"><i class="ti ti-users"></i>下周服侍<small id="blNextInfo"></small></div><div id="blFieldsNext"></div></section>
      <section class="bl-card"><div class="bl-h"><i class="ti ti-music"></i>本周诗歌与歌谱<small id="blSongsInfo"></small></div><div id="blSongs"></div></section>
      <details class="bl-card bl-fold" id="blNoticeCard"><summary><i class="ti ti-speakerphone"></i><span>特别通知</span><small id="blNoticeInfo">可选</small></summary><div id="blFieldsNotice"></div></details>
    </div>
    <div class="bl-col">
      <section class="bl-card">
        <div class="bl-h"><i class="ti ti-eye"></i>预览<small id="blPrevInfo"></small></div>
        <div class="bl-ctrl">
          <label class="bl-sel"><span><i class="ti ti-printer"></i>打印模式</span><select id="blModeSel" class="bl-input" onchange="BL.setMode(this.value)" aria-label="打印模式"></select></label>
          <div class="bl-mode-desc" id="blModeDesc"></div>
          <div class="bl-opts" id="blOpts"></div>
        </div>
        <div id="blPreview" class="bl-preview"></div>
      </section>
      <div class="bl-actions">
        <button type="button" class="bl-btn" id="blGoBtn" onclick="BL.generate()"><i class="ti ti-file-type-pdf"></i><span>生成 PDF</span></button>
        <button type="button" class="bl-btn primary" id="blSaveBtn" onclick="BL.save()" hidden><i class="ti ti-download"></i><span>下载 / 分享</span></button>
      </div>
      <div class="bl-done" id="blDone" hidden></div>
      <section class="bl-card">
        <div class="bl-h"><i class="ti ti-history"></i>历史周报<small>生成 PDF 时自动保存快照（本机）；之后修改排班不会改变它</small></div>
        <div id="blHistory"></div>
      </section>
    </div>
  </div>
</div>`;
    document.body.appendChild(ov);
    $('blDate').addEventListener('change', e => { const v = e.target.value; if (C.isDateKey(v)) setDate(v); });
    ov.addEventListener('input', e => {
      const t = e.target; if (!t || !t.dataset || !t.dataset.key || ui.snap) return;
      setEdit(ui.date, t.dataset.key, t.value);
      ui.result = null; schedule();
    });
    ov.addEventListener('toggle', e => { const d = e.target; if (d && d.dataset && d.dataset.grp) ui.openMore[d.dataset.grp] = d.open; }, true);   // 记住「其余 N 项」展开与否
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && !ov.hidden && !document.querySelector('.sl-dlg-ov')) close(); });
  }
  function schedule() { clearTimeout(ui.timer); ui.timer = setTimeout(() => refresh(false), 280); }

  function setDate(d) { ui.date = d; ui.snap = null; ui.result = null; refresh(true); }

  function srcBadge(src) {
    return src === 'auto' ? '<span class="bl-badge auto">自动</span>' : src === 'manual' ? '<span class="bl-badge manual">手动补充</span>' : '<span class="bl-badge miss">缺失</span>';
  }
  function autoText(f, auto) {
    const v = C.getPath(auto, f.key);
    if (Array.isArray(v)) return v.map(x => (x && x.title ? x.title + (x.teach ? '（教歌）' : '') : x)).join('\n');
    return v || '';
  }
  function fieldHtml(f, b, auto) {
    const a = f.src ? autoText(f, auto) : '';
    const src = b.sources[f.key];
    const ph = a ? (f.list ? a : '自动：' + a) : (f.req ? '缺失，可在这里补充' : (f.hint || '可选'));
    const big = f.list || f.multi;
    const hint = f.key === 'thisWeek.songs' ? '一行一首，按演唱顺序；行尾写（教歌）可标为教歌' : f.hint;
    const meta = `${f.src ? `来源 ${esc(f.src)}` : '排班里没有此字段，需手动填写'}${hint ? ' · ' + esc(hint) : ''}`;
    return `<label class="bl-field${src === 'missing' && f.req ? ' is-miss' : ''}">
      <span class="bl-fl">${esc(f.label)}${srcBadge(src)}</span>
      ${big ? `<textarea class="bl-input" rows="${f.list ? 4 : 2}" data-key="${esc(f.key)}" placeholder="${esc(ph)}"${ui.snap ? ' disabled' : ''}></textarea>`
      : `<input class="bl-input" type="text" data-key="${esc(f.key)}" placeholder="${esc(ph)}"${ui.snap ? ' disabled' : ''}>`}
      <span class="bl-meta">${meta}</span></label>`;
  }
  // 只展开「缺失的必填项」；已读取的和可选的收进「其余 N 项」
  function renderFields(b) {
    const auto = C.extractAuto(ui.state || {}, b.date);
    const edits = ui.snap ? {} : editsFor(b.date);
    const group = (prefix, hostId, gk) => {
      const fs = C.FIELDS.filter(f => f.key.startsWith(prefix));
      const need = fs.filter(f => f.req && b.sources[f.key] === 'missing');
      const rest = fs.filter(f => !need.includes(f));
      let h = need.length
        ? `<div class="bl-needhint"><i class="ti ti-alert-triangle"></i>缺 ${need.length} 项，请补充（不填则 PDF 里留空白下划线）</div>` + need.map(f => fieldHtml(f, b, auto)).join('')
        : '<div class="bl-allok"><i class="ti ti-circle-check"></i>必填信息已齐全</div>';
      if (rest.length) h += `<details class="bl-more" data-grp="${gk}"${ui.openMore[gk] ? ' open' : ''}><summary><span>其余 ${rest.length} 项</span><small>${need.length ? '已读取 / 可选' : '已自动读取，点开可修改'}</small></summary>${rest.map(f => fieldHtml(f, b, auto)).join('')}</details>`;
      $(hostId).innerHTML = h;
    };
    group('thisWeek.', 'blFieldsThis', 'thisWeek');
    group('nextWeek.', 'blFieldsNext', 'nextWeek');
    $('blFieldsNotice').innerHTML = C.FIELDS.filter(f => f.key.startsWith('notices')).map(f => fieldHtml(f, b, auto)).join('');
    const nn = (b.notices || []).length;
    $('blNoticeInfo').textContent = nn ? `已填 ${nn} 条` : '可选';
    if (nn) $('blNoticeCard').open = true;
    document.querySelectorAll('#blOverlay [data-key]').forEach(el => {
      const k = el.dataset.key;
      if (ui.snap) { const v = C.getPath(ui.snap, k); el.value = Array.isArray(v) ? v.map(x => (x && x.title ? x.title + (x.teach ? '（教歌）' : '') : x)).join('\n') : (v || ''); }
      else el.value = edits[k] != null ? edits[k] : '';
    });
  }
  // 本周诗歌：谱图缩略图 + 教歌 / 标记 / 载入状态（只读；教歌和标记在「选本周诗歌」里设置）
  function renderSongs(b) {
    const songs = b.thisWeek.songs || [];
    const has = songs.filter(s => s.src).length, tc = songs.filter(s => s.teach).length;
    $('blSongsInfo').textContent = songs.length ? `共 ${songs.length} 首 · ${has} 首有谱${tc ? ` · ${tc} 首教歌` : ''}` : '';
    const rows = songs.map((s, i) => {
      const mk = s.src && s.marks && Array.isArray(s.marks[C.markKey(s.src)]) && s.marks[C.markKey(s.src)].length;
      const st = !s.src ? '<span class="bl-song-st none">没有谱图</span>' : ui.scoreFail[s.src] ? '<span class="bl-song-st fail">谱图载入失败</span>' : ui.scoreImgs.has(s.src) ? '' : '<span class="bl-song-st">谱图载入中…</span>';
      return `<div class="bl-song${s.teach ? ' teach' : ''}"><span class="bl-song-n">${i + 1}</span>
        <span class="bl-thumb">${s.src ? `<img src="${esc(s.src)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.style.display='none'">` : '<i class="ti ti-photo-off"></i>'}</span>
        <span class="bl-song-b"><b>${esc(s.title)}</b><span class="bl-song-m">${s.teach ? '<em class="bl-tc"><i class="ti ti-school"></i>教歌</em>' : ''}${mk ? '<em class="bl-mk"><i class="ti ti-writing"></i>有标记</em>' : ''}${st}</span></span></div>`;
    }).join('');
    const sig = rows + '|' + songs.length;
    if (ui.songsSig !== sig) {
      ui.songsSig = sig;
      $('blSongs').innerHTML = songs.length
        ? `<div class="bl-songs">${rows}</div><div class="bl-meta">教歌、谱上的标记 / 涂改，在诗歌库「选本周诗歌」里设置；这里只读取，并随歌谱附页一起印出。</div>`
        : '<div class="bl-empty">本周还没有选歌。</div>';
    }
  }
  function renderOpts(b) {
    const logoOk = !!ui.logoImg, n = C.scoreItems(b).length;
    const chip = (on, dis, ic, t, small, fn) => `<button type="button" class="bl-chip${on ? ' on' : ''}" ${dis ? 'disabled' : ''} onclick="${fn}"><i class="ti ${ic}"></i>${esc(t)}${small ? `<small>${esc(small)}</small>` : ''}</button>`;
    $('blOpts').innerHTML =
      `<div class="bl-opt"><span class="bl-opt-l">字号</span><div class="bl-chips">${C.FONT_ORDER.map(id => chip(pref.font === id, false, 'ti-text-size', C.FONT_LEVELS[id].label, '', `BL.setFont('${id}')`)).join('')}</div></div>`
      + `<div class="bl-opt"><span class="bl-opt-l">封面标志</span><div class="bl-chips">${chip(b.logo.mode === 'logo', !logoOk || ui.snap, 'ti-photo', '教会 LOGO', logoOk ? '' : (ui.logoUrl ? '读取失败' : '未设置'), "BL.setLogo('logo')")}${chip(b.logo.mode === 'cross', ui.snap, 'ti-cross', '十字架', '', "BL.setLogo('cross')")}</div></div>`
      + `<div class="bl-opt"><span class="bl-opt-l">歌谱附页</span><div class="bl-chips">${chip(pref.scores && n > 0, !n, 'ti-photo', '附歌谱图片', n ? n + ' 首' : '本周没有谱图', `BL.setScores(${!pref.scores})`)}</div></div>`;
  }
  function renderDate(b) {
    $('blDate').value = b.date; $('blDate').disabled = !!ui.snap;
    const cur = C.currentSunday();
    const chips = [['上周', C.addDays(cur, -7)], ['本周主日', cur], ['下周', C.addDays(cur, 7)]];
    $('blDateChips').innerHTML = chips.map(([t, d]) => `<button type="button" class="bl-chip${d === b.date ? ' on' : ''}" ${ui.snap ? 'disabled' : ''} onclick="BL.setDate('${d}')">${t}<small>${C.dateShort(d)}</small></button>`).join('');
    $('blDateInfo').innerHTML = `${esc(C.dateZh(b.date))} ${esc(b.weekday)} · 下周服侍读取 <b>${esc(C.dateZh(b.nextDate))}</b>（所选日期 + 7 天）· 时区 America/Sao_Paulo`;
    $('blNextInfo').textContent = `${C.dateZh(b.nextDate)} ${C.weekdayZh(b.nextDate)}`;
    const from = ui.stateFrom;
    const mg = ui.mgmtFrom === 'cloud' ? '' : ui.mgmtFrom.startsWith('cache:') ? ' · 晚餐/主理用缓存' : ui.mgmt ? '' : ' · 晚餐/主理未读到';
    $('blSrc').textContent = ui.snap ? '历史快照' : (from === 'cloud' ? '排班已同步' : from.startsWith('cache:') ? '离线 · 使用上次读取的排班' : from === 'app' ? '离线 · 无讲道信息' : '读取中…') + (ui.snap ? '' : mg);
    $('blTestBadge').hidden = !b.test;
    $('blSnapBanner').innerHTML = ui.snap
      ? `<div class="bl-banner"><i class="ti ti-lock"></i><div>正在查看 ${esc(new Date(ui.snap.generatedAt).toLocaleString())} 生成的历史快照（${esc(C.dateZh(ui.snap.date))}）。内容已固定，不随排班变化。</div><button type="button" class="bl-chip" onclick="BL.exitSnap()">返回编辑</button></div>` : '';
  }
  // 数据检查：放在页面顶部的通知，可以关闭；内容变了会重新出现，关掉后顶栏留一个小铃铛可以再打开
  function noticeItems(b) {
    const over = Object.keys(ui.fits || {}).filter(n => ui.fits[n].overflow);
    const warnK = C.FONT_LEVELS[pref.font].warn;
    const shrunk = Object.keys(ui.fits || {}).filter(n => n <= 4 && !ui.fits[n].overflow && ui.fits[n].k < warnK);
    const it = [];
    if (b.test) it.push({ lv: 'warn', ic: 'ti-flask', t: '这是测试数据生成的样本，不能作为正式周报。' });
    if (over.length) it.push({ lv: 'bad', ic: 'ti-alert-octagon', t: `第 ${over.join('、')} 页内容太多，缩小字号后仍放不下。请精简内容（例如通知、大纲、诗歌），否则导出时会提示。` });
    if (b.missing.length) it.push({ lv: 'miss', ic: 'ti-alert-triangle', t: `缺少 ${b.missing.length} 项信息（PDF 中会留空白下划线，不会编造）：${b.missing.join('、')}` });
    if (pref.scores) {
      const songs = b.thisWeek.songs || [];
      const none = songs.map((s, i) => (s.src ? 0 : i + 1)).filter(Boolean);
      const fail = C.scoreItems(b).filter(x => ui.scoreFail[x.s.src]).map(x => x.no);
      if (fail.length) it.push({ lv: 'warn', ic: 'ti-photo-off', t: `第 ${fail.join('、')} 首的谱图没能载入（网络问题？），点右上角刷新可重试；不处理的话歌谱附页里这些页会留空。` });
      if (songs.length && none.length) it.push({ lv: 'info', ic: 'ti-photo', t: `第 ${none.join('、')} 首还没有谱图，歌谱附页里不会出现。` });
    }
    b.notes.forEach(n => it.push({ lv: 'info', ic: 'ti-info-circle', t: n }));
    if (shrunk.length) it.push({ lv: 'info', ic: 'ti-text-size', t: `第 ${shrunk.join('、')} 页内容较多，已自动缩小字号以完整显示。` });
    return it;
  }
  function renderStatus(b) {
    const items = noticeItems(b);
    const sig = b.date + '|' + items.map(x => x.t).join('|');
    ui.noticeSig = sig; ui.noticeN = items.length;
    const dismissed = !!items.length && ui.noticeOff === sig;
    const lv = items.some(x => x.lv === 'bad') ? 'bad' : items.some(x => x.lv === 'miss') ? 'miss' : items.some(x => x.lv === 'warn') ? 'warn' : 'info';
    const title = { bad: '有内容放不下', miss: '有必填信息缺失', warn: '请注意', info: '提示' }[lv];
    const ic = { bad: 'ti-alert-octagon', miss: 'ti-alert-triangle', warn: 'ti-alert-circle', info: 'ti-info-circle' }[lv];
    $('blNotice').innerHTML = items.length && !dismissed
      ? `<div class="bl-notice ${lv}" role="status"><div class="bl-notice-h"><i class="ti ${ic}"></i><b>数据检查 · ${esc(title)}</b><button type="button" class="bl-notice-x" onclick="BL.dismissNotice()" aria-label="关闭通知"><i class="ti ti-x"></i></button></div>${items.map(x => `<div class="bl-notice-r ${x.lv}"><i class="ti ${x.ic}"></i><span>${esc(x.t)}</span></div>`).join('')}</div>` : '';
    $('blBell').hidden = !(dismissed);
    $('blBellN').textContent = String(items.length);
  }
  function modeDiagram(id) {
    const cell = (n, rot) => `<span class="bl-mini-p${rot ? ' rot' : ''}">${String(n).padStart(2, '0')}</span>`;
    if (id === 'mobile') return `<div class="bl-mini mob">${[1, 2, 3, 4].map(n => `<span class="bl-mini-a5">${String(n).padStart(2, '0')}</span>`).join('')}</div>`;
    const m = C.MODES[id];
    return `<div class="bl-mini">${m.sheets.map(s => s.rotate ? `<span class="bl-mini-s">${cell(3, 1)}${cell(2, 1)}</span>` : `<span class="bl-mini-s">${cell(s.left)}${cell(s.right)}</span>`).join('')}</div>`;
  }
  // 打印模式：下拉选择；选项只在第一次 / 完整刷新时重建（免得手机上弹出的选择框被刷新打断）
  function renderModes(b, rebuild) {
    const sel = $('blModeSel');
    if (rebuild || !sel.options.length) sel.innerHTML = C.MODE_ORDER.map(id => `<option value="${id}">${esc(C.MODES[id].label)}${C.MODES[id].isDefault ? '（默认）' : ''}</option>`).join('');
    sel.value = pref.mode; sel.disabled = ui.busy;
    const m = C.MODES[pref.mode], n = nScores(b);
    const extra = n ? C.layoutOf(pref.mode, n).length - C.layoutOf(pref.mode, 0).length : 0;
    const note = !n ? '' : (m.sheets ? `另附歌谱 ${n} 首，多 ${extra} 页：每 4 首一张纸，双面打印后沿中线裁开，每半张正反面各一首。` : `另附歌谱 ${n} 页，每首一页，接在第 4 页后面。`);
    $('blModeDesc').innerHTML = `${modeDiagram(pref.mode)}<div class="bl-mode-t">${esc(m.desc)}${note ? `<br><b>${esc(note)}</b>` : ''}</div>`;
  }
  async function renderPreview(b) {
    const gen = ++ui.gen;
    const host = $('blPreview');
    const n = nScores(b);
    const r = C.renderLogicalPages(mkCanvas, b, assets(b), PREVIEW_SCALE, n);
    if (gen !== ui.gen) return;
    ui.fits = r.fits;
    const lay = C.layoutOf(pref.mode, n);
    host.className = 'bl-preview ' + pref.mode;
    host.innerHTML = '';
    const pname = p => (p ? (p <= 4 ? '第' + p + '页' : '歌谱' + (p - 4)) : '空白');
    lay.forEach((sh, i) => {
      const c = C.composeSheet(mkCanvas, sh, r.canvases, PREVIEW_SCALE);
      c.className = 'bl-sheet'; c.setAttribute('role', 'img');
      const what = sh.slots.map(s => pname(s.page)).join(' | ') + (sh.rotate ? '，整面旋转 180°' : '');
      c.setAttribute('aria-label', `PDF 第 ${i + 1} 页：${what}`);
      const fig = document.createElement('figure'); fig.className = 'bl-fig' + (sh.scoreSheet ? ' score' : '');
      const cap = document.createElement('figcaption');
      cap.textContent = `PDF 第 ${i + 1} 页 · ${what}`;
      fig.appendChild(c); fig.appendChild(cap); host.appendChild(fig);
    });
    const m = C.MODES[pref.mode];
    $('blPrevInfo').textContent = `${m.paper.toUpperCase()} ${m.orientation === 'landscape' ? '横向' : '竖向'} · 共 ${lay.length} 页${n ? `（含歌谱 ${n} 首）` : ''}`;
  }
  function renderHistory() {
    const list = snaps();
    $('blHistory').innerHTML = list.length ? list.map(s => `<div class="bl-hist${ui.snap && ui.snap.id === s.id ? ' on' : ''}">
        <div class="bl-hist-t"><b>${esc(C.dateZh(s.date))}</b>${s.test ? '<span class="bl-badge miss">TEST</span>' : ''}<small>生成于 ${esc(new Date(s.generatedAt).toLocaleString())}${s.exportMode && C.MODES[s.exportMode] ? ' · ' + esc(C.MODES[s.exportMode].short) : ''}</small>
        <span class="bl-hist-s">${esc(s.thisWeek.sermonTitle || '（无讲道主题）')}</span></div>
        <div class="bl-hist-b"><button type="button" class="bl-chip" onclick="BL.viewSnap('${esc(s.id)}')">查看</button><button type="button" class="bl-chip" onclick="BL.exportSnap('${esc(s.id)}')">导出 JSON</button><button type="button" class="bl-chip" onclick="BL.delSnap('${esc(s.id)}')" aria-label="删除快照"><i class="ti ti-trash"></i></button></div></div>`).join('')
      : '<div class="bl-empty">还没有历史周报。生成 PDF 后会在这里保存一份快照。</div>';
  }
  function renderActions() {
    const go = $('blGoBtn'), sv = $('blSaveBtn');
    go.disabled = ui.busy;
    go.querySelector('span').textContent = ui.busy ? (ui.busyMsg || '生成中…') : ui.result ? '重新生成' : '生成 PDF';
    sv.hidden = !ui.result;
    $('blDone').hidden = !ui.result;
    if (ui.result) $('blDone').innerHTML = `<i class="ti ti-circle-check"></i>已生成 ${esc(ui.result.name)} · ${ui.result.pages} 页 · ${(ui.result.blob.size / 1048576).toFixed(2)} MB`;
  }

  async function refresh(full) {
    if (!ui.built || $('blOverlay').hidden) return;
    let b;
    try { b = current(); } catch (e) { diag(e, 'build'); toast('周报数据有误：' + e.message, 4000); return; }
    ui.bulletin = b;
    renderDate(b);
    if (full) { renderFields(b); renderHistory(); }
    else {   // 只刷新来源标记，不动输入框（免得打字时光标跳）
      document.querySelectorAll('#blOverlay .bl-field').forEach(el => {
        const inp = el.querySelector('[data-key]'); if (!inp) return;
        const src = b.sources[inp.dataset.key]; const badge = el.querySelector('.bl-badge');
        if (badge) badge.outerHTML = srcBadge(src);
        el.classList.toggle('is-miss', src === 'missing' && !!(C.FIELDS.find(f => f.key === inp.dataset.key) || {}).req);
      });
    }
    renderModes(b, full);
    renderOpts(b);
    renderSongs(b);
    kickScores(b);   // 谱图在后台载入，载完会自动再刷新预览
    await renderPreview(b);
    renderStatus(b);
    renderActions();
  }

  // ───────── PDF ─────────
  function ensureJsPDF() {
    if (window.jspdf && window.jspdf.jsPDF) return Promise.resolve();
    return new Promise((ok, no) => {
      const el = document.createElement('script');
      el.src = JSPDF_URL; el.onload = () => (window.jspdf && window.jspdf.jsPDF) ? ok() : no(new Error('jsPDF'));
      el.onerror = () => no(new Error('load jsPDF'));
      document.head.appendChild(el);
    });
  }
  // 用同一份周报对象 b 生成指定模式的 PDF（Blob）。逻辑页按需逐页画，用完即放，歌谱页多时也省手机内存
  async function makePdf(b, modeId) {
    await ensureJsPDF();
    const m = C.MODES[modeId];
    const lay = C.layoutOf(modeId, nScores(b)), a = assets(b);
    const last = {}; lay.forEach((sh, i) => sh.slots.forEach(sl => { if (sl.page) last[sl.page] = i; }));
    const cache = {}, fits = {};
    const doc = new window.jspdf.jsPDF({ unit: 'pt', format: m.paper, orientation: m.orientation, compress: true });
    doc.setProperties({ title: `${b.template.titleZh} ${b.date}${b.test ? '（测试样本）' : ''}`, subject: m.label, creator: '诗歌库 · 主日周报', keywords: `bulletin ${b.date} ${modeId}` });
    const pw = doc.internal.pageSize.getWidth(), ph = doc.internal.pageSize.getHeight();
    for (let i = 0; i < lay.length; i++) {
      const sh = lay[i];
      if (i) doc.addPage(m.paper, m.orientation);
      sh.slots.forEach(sl => { if (sl.page && !cache[sl.page]) { const r = C.renderLogicalPage(mkCanvas, b, a, PDF_SCALE, sl.page); cache[sl.page] = r.canvas; fits[sl.page] = r.fit; } });
      const c = C.composeSheet(mkCanvas, sh, cache, PDF_SCALE);
      doc.addImage(c.toDataURL('image/jpeg', 0.95), 'JPEG', 0, 0, pw, ph, undefined, 'FAST');
      c.width = c.height = 0;   // 及时释放（手机内存）
      Object.keys(cache).forEach(pn => { if (last[pn] <= i) { cache[pn].width = cache[pn].height = 0; delete cache[pn]; } });
      await new Promise(ok => setTimeout(ok, 0));   // 让界面喘口气
    }
    return { blob: doc.output('blob'), pages: doc.getNumberOfPages(), fits };
  }
  async function confirmIssues(b) {
    const over = Object.keys(ui.fits || {}).filter(n => ui.fits[n].overflow);
    const ask = (msg) => (typeof slConfirm === 'function' ? slConfirm(msg, { okText: '仍然导出' }) : Promise.resolve(window.confirm(msg)));
    if (over.length && !(await ask(`第 ${over.join('、')} 页内容放不下，最小字号下仍超出页边距，打印可能被裁切。建议先精简内容。仍然导出吗？`))) return false;
    const fail = pref.scores ? C.scoreItems(b).filter(x => ui.scoreFail[x.s.src]).map(x => x.no) : [];
    if (fail.length && !(await ask(`第 ${fail.join('、')} 首的谱图没能载入，歌谱附页里这些页会留空。仍然导出吗？`))) return false;
    if (b.missing.length && !(await ask(`还缺少：${b.missing.join('、')}。PDF 中这些位置会留空白下划线。确定导出吗？`))) return false;
    return true;
  }
  async function generate() {
    if (ui.busy) return;
    const b = ui.bulletin || current();
    if (nScores(b)) {   // 先等歌谱图片载完，免得导出的附页是空的
      ui.busy = true; ui.busyMsg = '载入歌谱…'; renderActions();
      try { await waitScores(b); } finally { ui.busy = false; ui.busyMsg = ''; }
      await refresh(false);
    }
    if (!(await confirmIssues(b))) { renderActions(); return; }
    ui.busy = true; ui.result = null; renderActions();
    try {
      const out = await makePdf(b, pref.mode);
      const snap = ui.snap || saveSnap(b, pref.mode);
      ui.result = { blob: out.blob, pages: out.pages, name: C.fileName(snap, pref.mode) };
      renderHistory();
    } catch (e) {
      diag(e, 'generate');
      toast('生成失败：' + ((e && e.message === 'load jsPDF') ? '没能加载 PDF 组件，请检查网络后重试' : '请稍后再试'), 4000);
    } finally { ui.busy = false; renderActions(); }
  }
  async function save() {
    const r = ui.result; if (!r) return;
    const file = new File([r.blob], r.name, { type: 'application/pdf' });
    const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
    if (mobile && navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: r.name }); return; } catch (e) { if (e && e.name === 'AbortError') return; }
    }
    download(r.blob, r.name);
    if (/MicroMessenger/i.test(navigator.userAgent)) toast('微信里可能无法下载，请用 Safari / Chrome 打开本页再导出', 5000);
    else toast('✅ 已开始下载');
  }
  function download(blob, name) {
    const u = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 60000);
  }

  // ───────── 打开 / 关闭 ─────────
  let prevOverflow = '';
  async function open() {
    build();
    const ov = $('blOverlay');
    ov.hidden = false; prevOverflow = document.body.style.overflow; document.body.style.overflow = 'hidden';
    const warm = primeFromCache();
    if (warm) {   // 有缓存：立刻出预览，下面后台刷新
      await refresh(true);
    } else {
      $('blPreview').innerHTML = '<div class="bl-empty">正在读取排班…</div>';
    }
    try { ov.querySelector('.bl-icon').focus({ preventScroll: true }); } catch (_) { /* 忽略 */ }
    await loadState(false);
    if (!ui.snap && !ov.hidden) {
      const typing = document.activeElement && ov.contains(document.activeElement) && document.activeElement.matches('[data-key]');
      await refresh(!typing);   // 正在打字就只刷新来源标记，免得光标跳
    }
    kickLogo();
  }
  function close() {
    const ov = $('blOverlay'); if (!ov) return;
    ov.hidden = true; document.body.style.overflow = prevOverflow;
    if (/[?&]bulletin=1/.test(location.search) || location.hash === '#bulletin') {
      try { history.replaceState(null, '', location.pathname); } catch (_) { /* 忽略 */ }
    }
  }

  window.BL = {
    _real: true,
    open, close,
    async reload() { ui.scoreFail = {}; await loadState(true); ui.result = null; await refresh(true); kickLogo(); toast(ui.stateFrom === 'cloud' ? (ui.mgmtFrom === 'cloud' ? '已重新读取排班和晚餐服侍' : '已重新读取排班（管理系统读取失败，晚餐 / 主理用的是本机缓存）') : '读取云端失败，显示的是本机缓存', 3200); },
    setDate(d) { if (C.isDateKey(d)) setDate(d); },
    setMode(id) { if (!C.MODES[id]) return; pref.mode = id; lsSet(LS_PREF, pref); ui.result = null; refresh(false); },
    setFont(id) { if (!C.FONT_LEVELS[id]) return; pref.font = id; lsSet(LS_PREF, pref); ui.result = null; refresh(false); },
    setScores(on) { pref.scores = !!on; lsSet(LS_PREF, pref); ui.result = null; refresh(false); },
    dismissNotice() { ui.noticeOff = ui.noticeSig; renderStatus(ui.bulletin || current()); },
    showNotice() { ui.noticeOff = ''; renderStatus(ui.bulletin || current()); const n = $('blNotice'); if (n && n.scrollIntoView) n.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); },
    setLogo(v) { pref.logo = v === 'logo' ? 'logo' : 'cross'; lsSet(LS_PREF, pref); ui.result = null; refresh(false); },
    generate, save,
    viewSnap(id) { const s = snaps().find(x => x.id === id); if (!s) return; ui.snap = C.cloneSnapshot(s); ui.result = null; refresh(true); },
    exitSnap() { ui.snap = null; ui.result = null; refresh(true); },
    exportSnap(id) { const s = snaps().find(x => x.id === id); if (s) download(new Blob([JSON.stringify(s, null, 2)], { type: 'application/json' }), `主日周报快照_${s.date}${s.test ? '_TEST' : ''}.json`); },
    async delSnap(id) {
      const ok = typeof slConfirm === 'function' ? await slConfirm('删除这份历史周报快照？（只删本机记录，不影响排班）', { okText: '删除', danger: true }) : window.confirm('删除这份快照？');
      if (!ok) return;
      lsSet(LS_SNAPS, snaps().filter(x => x.id !== id));
      if (ui.snap && ui.snap.id === id) ui.snap = null;
      refresh(true);
    },
    // 供自动化测试使用（只读）
    _t: { ui, current, makePdf, snaps, loadState, mode: () => pref.mode, pref },
  };

  // 网址带 ?bulletin=1 或 #bulletin 时直接打开
  function autoOpen() { if (/[?&]bulletin=1/.test(location.search) || location.hash === '#bulletin') setTimeout(open, 300); }
  if (document.readyState === 'complete') autoOpen(); else window.addEventListener('load', autoOpen);
})();
