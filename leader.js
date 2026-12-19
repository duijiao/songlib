/* 诗歌库 · 主领账号
 * 对外入口：window.LD
 *  • 注册：登录窗口里切到「注册主领账号」，填邮箱 / 密码，选「我是谁」（名字取自排班表里的主领，也可以手填）。
 *          注册后状态是「待确认」，不能选歌；管理员在「⋯ 更多 → 主领账号」里点「通过」才开放权限。
 *  • 选歌：已确认的主领可以选「本周」的诗歌（只能改自己带领的那一周）；管理员不受限制。
 *  • 历史：每周诗歌和每周的主领是对应的（排班表 schedule_data 里的「主领」 × 使用记录 song_data），
 *          所以选歌时可以只看「我带领过的」歌，也可以按周翻看自己以前选过的全部诗歌，点一下就加进本周。
 *          管理员可以在选歌页的筛选里换成任意一位主领来看。
 * 数据库：supabase_leaders.sql（管理员名单 / 主领资料 / 保存本周歌单的接口 / 收紧管理员权限）。
 * 依赖 app.js 里的全局：isAdmin / isLeader / isLoggedIn / leaderInfo / scheduleData / songData / songLibrary / weekPickSel /
 *   supabaseClient / initSupabaseClient / slResolveRole / updateAdminUI / closeAdminLogin / doAdminLogin / renderWeekPick /
 *   songLibCurWeekKey / findSongLibEntryByTitle / showToast / escapeHtml / slConfirm / slDiag
 *   （弹窗的「返回键」处理由 app.js 里统一接管：所有带 modal-overlay 的层打开时自动入栈）
 */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const esc = s => escapeHtml(s == null ? '' : String(s));
  const toast = (m, d) => { try { showToast(m, d); } catch (e) { /* 忽略 */ } };
  const diag = (e, where) => { try { slDiag(e, 'LD.' + where); } catch (_) { console.error(where, e); } };
  const client = () => { try { return initSupabaseClient() ? supabaseClient : null; } catch (e) { return null; } };

  // ───────── 排班表里的主领 ─────────
  function leadSlot(key) {
    const arr = (typeof scheduleData !== 'undefined' && scheduleData && scheduleData[key]) || [];
    return Array.isArray(arr) ? arr.find(s => s && s.role === '主领') || null : null;
  }
  function slotPersons(sh) {
    if (!sh) return [];
    const ps = Array.isArray(sh.persons) && sh.persons.length ? sh.persons : String(sh.name || '').split('/');
    return ps.map(x => String(x).trim()).filter(Boolean);
  }
  // 这一周「实际带领」的主领（请假的不算）
  function weekLeaders(key) {
    const sh = leadSlot(key);
    if (!sh) return [];
    const leave = new Set(Array.isArray(sh.leavePersons) ? sh.leavePersons.map(x => String(x).trim()) : []);
    return slotPersons(sh).filter(p => !leave.has(p));
  }
  // 排班表里出现过的所有主领名字（按出现次数多→少）
  function names() {
    const cnt = new Map();
    Object.keys(scheduleData || {}).forEach(k => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) return;
      slotPersons(leadSlot(k)).forEach(p => cnt.set(p, (cnt.get(p) || 0) + 1));
    });
    return [...cnt.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh')).map(x => x[0]);
  }
  // 这位主领以前带领过的周（不含本周及以后）：[{ key, songs:[title…] }]，新的在前
  function historyWeeks(name) {
    name = String(name || '').trim();
    if (!name) return [];
    const cur = (typeof weekPickKey !== 'undefined' && weekPickKey) || songLibCurWeekKey();   // 提前选下周时，本周唱的也算历史
    const out = [];
    Object.keys(songData || {}).forEach(k => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(k) || k >= cur) return;
      const titles = (songData[k] || []).map(x => x && String(x.title || '').trim()).filter(Boolean);
      if (!titles.length || !weekLeaders(k).includes(name)) return;
      out.push({ key: k, songs: titles });
    });
    return out.sort((a, b) => b.key.localeCompare(a.key));
  }
  // 歌名 → { count 带过几次, last 最近一次的日期 }
  function history(name) {
    const m = new Map();
    historyWeeks(name).forEach(w => {
      new Set(w.songs).forEach(t => {
        const o = m.get(t);
        if (!o) m.set(t, { count: 1, last: w.key });
        else { o.count++; if (w.key > o.last) o.last = w.key; }
      });
    });
    return m;
  }
  // 主领只能改自己带领的那一周（排班表没排主领时不限）；数据库里还会再检查一次
  function canEditWeek(key) {
    if (isAdmin) return true;
    const ls = weekLeaders(key), me = leaderInfo && leaderInfo.name;
    const slotAll = slotPersons(leadSlot(key));
    if (!slotAll.length || (me && ls.includes(me))) return true;
    toast(me && slotAll.includes(me) ? '你这一周请假了，不能选歌；如需代选请联系管理员' : `这一周排的主领是 ${slotAll.join('、')}，不是你。如需代选请联系管理员`, 4500);
    return false;
  }

  // ───────── 选歌页：筛选条里的「我带领过的」 ─────────
  function pickFilterHtml(sel, mineSort) {
    if (isAdmin) {
      const ns = names();
      if (!ns.length) return '';
      return `<span class="ld-pick-sel"><i class="ti ti-microphone-2"></i><select data-f="leader" aria-label="按主领筛选"><option value="">按主领筛选…</option>`
        + ns.map(n => `<option value="${esc(n)}"${n === sel ? ' selected' : ''}>${esc(n)}</option>`).join('')
        + `</select></span>` + (sel ? `<button type="button" class="week-pick-tag mine${mineSort ? ' on' : ''}" data-f="minesort"><i class="ti ti-sort-descending"></i>常选的在前</button><button type="button" class="week-pick-tag" data-f="hist"><i class="ti ti-history"></i>${esc(sel)}的历史</button>` : '');
    }
    const me = leaderInfo && leaderInfo.name;
    if (!isLeader || !me) return '';
    const n = history(me).size;
    return `<button type="button" class="week-pick-tag mine${sel ? ' on' : ''}" data-f="mine"><i class="ti ti-microphone-2"></i>我带领过的 ${n}</button>`
      + `<button type="button" class="week-pick-tag mine${mineSort ? ' on' : ''}" data-f="minesort"><i class="ti ti-sort-descending"></i>我常选的在前</button>`
      + `<button type="button" class="week-pick-tag" data-f="hist"><i class="ti ti-history"></i>我的历史</button>`;
  }

  // ───────── 历史：按周翻看，点歌名加入 / 移出本周 ─────────
  let histName = '';
  function histEl() {
    let ov = $('ldHistOverlay');
    if (ov) return ov;
    ov = document.createElement('div');
    ov.className = 'modal-overlay'; ov.id = 'ldHistOverlay';
    ov.setAttribute('onclick', 'LD.closeHistory(event)');
    ov.innerHTML = `<div class="ld-sheet" role="dialog" aria-modal="true" aria-labelledby="ldHistTitle" onclick="event.stopPropagation()">
      <div class="picker-handle"></div>
      <button type="button" class="ld-x" onclick="LD.closeHistory()" aria-label="关闭"><i class="ti ti-x"></i></button>
      <div class="ld-title" id="ldHistTitle"></div>
      <div class="ld-sub" id="ldHistSub"></div>
      <div class="ld-hist-body" id="ldHistBody"></div>
    </div>`;
    document.body.appendChild(ov);
    ov.firstElementChild.addEventListener('click', e => {   // 弹层本身会拦住点击冒泡，所以绑在里面这一层
      const w = e.target.closest && e.target.closest('[data-wk]');
      if (w) { addWeek(w.dataset.wk); return; }
      const b = e.target.closest && e.target.closest('[data-t]'); if (!b) return;
      toggleTitle(b.dataset.t);
    });
    return ov;
  }
  function toggleTitle(t) {
    const lib = findSongLibEntryByTitle(t);
    if (!lib) { toast('诗歌库里现在没有《' + t + '》'); return; }
    const i = weekPickSel.indexOf(lib.title);
    if (i >= 0) weekPickSel.splice(i, 1); else weekPickSel.push(lib.title);
    renderWeekPick();
    renderHist();
  }
  // 整周带入：把那一周的歌一次全加进本周已选（已经选了的跳过，诗歌库里已经没有的跳过）
  function addWeek(key) {
    const w = historyWeeks(histName).find(x => x.key === key); if (!w) return;
    let add = 0, miss = 0, had = 0;
    new Set(w.songs).forEach(t => {
      const lib = findSongLibEntryByTitle(t);
      if (!lib) { miss++; return; }
      if (weekPickSel.includes(lib.title)) { had++; return; }
      weekPickSel.push(lib.title); add++;
    });
    renderWeekPick(); renderHist();
    toast(add ? `已带入 ${add} 首${had ? `（另有 ${had} 首已在歌单里）` : ''}${miss ? `，${miss} 首诗歌库里已没有` : ''}` : (had ? '这周的歌都已经在歌单里了' : '这周的歌诗歌库里都没有了'), 2800);
  }
  function renderHist() {
    const ws = historyWeeks(histName);
    const uniq = new Set(); ws.forEach(w => w.songs.forEach(t => uniq.add(t)));
    $('ldHistTitle').textContent = `${histName || ''} 带领过的诗歌`;
    $('ldHistSub').textContent = ws.length ? `共 ${ws.length} 周 · ${uniq.size} 首不同的歌　点歌名加入 / 移出本周` : '';
    const body = $('ldHistBody');
    if (!ws.length) {
      body.innerHTML = `<div class="ld-empty"><i class="ti ti-music-off"></i>还没有找到记录<small>历史按「排班表里排你为主领的那一周 + 那周选的诗歌」对应起来；如果以前的周没有排主领，就不会出现在这里。</small></div>`;
      return;
    }
    const counts = history(histName);
    body.innerHTML = ws.map(w => {
      const d = new Date(w.key + 'T00:00:00');
      return `<div class="ld-wk"><div class="ld-wk-d"><span>${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 · ${w.songs.length} 首</span><button type="button" class="ld-wkadd" data-wk="${w.key}"><i class="ti ti-playlist-add"></i>整周带入</button></div><div class="ld-wk-s">${
        w.songs.map(t => {
          const lib = findSongLibEntryByTitle(t);
          const on = lib && weekPickSel.includes(lib.title);
          return `<button type="button" class="ld-song${on ? ' on' : ''}${lib ? '' : ' gone'}" data-t="${esc(t)}" title="${lib ? (on ? '点一下移出本周' : '点一下加入本周') : '诗歌库里已经没有这首'}">${on ? '<i class="ti ti-check"></i>' : ''}${esc(t)}${counts.get(t) && counts.get(t).count > 1 ? `<em>${counts.get(t).count}</em>` : ''}</button>`;
        }).join('')}</div></div>`;
    }).join('');
  }
  function openHistory(name) {
    name = String(name || '').trim();
    if (!name) { toast('请先选一位主领'); return; }
    histName = name;
    histEl(); renderHist();
    $('ldHistOverlay').classList.add('open');
    $('ldHistBody').scrollTop = 0;
  }
  function closeHistory(e) {
    if (e && e.target !== e.currentTarget) return;
    const ov = $('ldHistOverlay'); if (!ov) return;
    ov.classList.remove('open');
  }

  // ───────── 登录窗口：登录 / 注册 ─────────
  let mode = 'login';
  function setMode(m) {
    mode = m === 'register' ? 'register' : 'login';
    const reg = mode === 'register';
    const g = (id) => $(id);
    if (g('adminLoginTitle')) g('adminLoginTitle').textContent = reg ? '注册主领账号' : '登录';
    if (g('adminLoginSub')) g('adminLoginSub').textContent = reg
      ? '注册后要等管理员确认，确认之后才能选歌'
      : '管理员、主领（个人账号或共用账号）都从这里登录';
    if (g('ldRegBox')) g('ldRegBox').hidden = !reg;
    if (g('adminLoginSubmit')) g('adminLoginSubmit').textContent = reg ? '注册' : '登录';
    const pw = g('adminLoginPass');
    if (pw) { pw.placeholder = reg ? '设置密码（至少 6 位）' : '密码'; pw.autocomplete = reg ? 'new-password' : 'current-password'; }
    const em = g('adminLoginEmail'); if (em) em.placeholder = reg ? '邮箱（用来登录）' : '邮箱';
    document.querySelectorAll('#ldTabs button').forEach(b => b.classList.toggle('on', b.dataset.m === mode));
    const err = g('adminLoginError'); if (err) { err.classList.remove('show', 'ok'); }
    if (reg) fillNameSelect();
  }
  function fillNameSelect() {
    const sel = $('ldRegName'); if (!sel) return;
    const ns = names(), keep = sel.value;
    sel.innerHTML = `<option value="">请选择：我是谁</option>` + ns.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('') + `<option value="__other">其他（自己填名字）</option>`;
    if (keep && [...sel.options].some(o => o.value === keep)) sel.value = keep;
    onNameChange();
  }
  function onNameChange() {
    const sel = $('ldRegName'), w = $('ldRegOtherWrap'); if (!sel || !w) return;
    w.hidden = sel.value !== '__other';
    if (!w.hidden) setTimeout(() => { const i = $('ldRegOther'); if (i) i.focus(); }, 30);
  }
  function showMsg(text, ok) {
    const el = $('adminLoginError'); if (!el) return;
    el.textContent = text; el.classList.add('show'); el.classList.toggle('ok', !!ok);
  }
  async function register() {
    const c = client();
    if (!c) { toast('无法连接 Supabase'); return; }
    const email = $('adminLoginEmail').value.trim(), pass = $('adminLoginPass').value;
    let name = $('ldRegName').value;
    if (name === '__other') name = $('ldRegOther').value.trim();
    if (!/^\S+@\S+\.\S+$/.test(email)) { showMsg('请填写正确的邮箱'); return; }
    if (pass.length < 6) { showMsg('密码至少 6 位'); return; }
    if (!name) { showMsg('请选择「我是谁」，或选「其他」自己填名字'); return; }
    if (name.length > 20) { showMsg('名字太长了（最多 20 个字）'); return; }
    const btn = $('adminLoginSubmit'); btn.disabled = true;
    try {
      const { data, error } = await c.auth.signUp({ email, password: pass, options: { data: { leader_name: name } } });
      if (error) {
        const m = String(error.message || '');
        showMsg(/already|registered/i.test(m) ? '这个邮箱已经注册过了，请直接登录' : /password/i.test(m) ? '密码太简单，请换一个（至少 6 位）' : /rate|limit/i.test(m) ? '操作太频繁了，请稍后再试' : '注册失败：' + m);
        return;
      }
      if (data && data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
        showMsg('这个邮箱已经注册过了，请直接登录'); setMode('login'); return;
      }
      try { localStorage.setItem('songlibAdminEmail', email); } catch (e) { diag(e, 'register'); }
      if (data && data.session) {   // 没开邮箱验证：注册完就已经登录了
        await slResolveRole(data.session);
        closeAdminLogin();
        updateAdminUI();
        toast('✅ 注册成功！等管理员确认后就可以选歌了', 5000);
      } else {
        showMsg('注册成功！请先到邮箱点一下确认链接，再回来登录；登录后还要等管理员确认才能选歌。', true);
        $('adminLoginPass').value = '';
      }
    } finally { btn.disabled = false; }
  }
  function submit() { if (mode === 'register') return register(); return doAdminLogin(); }

  // ───────── 管理员：主领账号管理 ─────────
  const st = { rows: [], devices: [], ok: false, missing: false, loading: null };
  const STATUS = { pending: '待确认', approved: '已通过', rejected: '已停用' };
  function pendingCount() { return isAdmin && st.ok ? st.rows.filter(r => r.status === 'pending').length : 0; }
  async function load() {
    const c = client();
    if (!c || !isAdmin) { st.rows = []; st.ok = false; return false; }
    if (st.loading) return st.loading;
    st.loading = (async () => {
      try {
        const { data, error } = await c.from('leader_profiles').select('*').order('created_at', { ascending: false });
        if (error) {
          st.rows = []; st.ok = false;
          const m = String(error.message || '').toLowerCase();
          st.missing = error.code === 'PGRST205' || error.code === '42P01' || m.includes('schema cache') || m.includes('does not exist');
          return false;
        }
        st.rows = data || []; st.ok = true; st.missing = false;
        try {   // 共用账号绑定的设备（没执行新版 SQL 时这张表不存在，忽略即可）
          const d = await c.from('leader_devices').select('*').order('last_seen', { ascending: false });
          st.devices = d.error ? [] : (d.data || []);
        } catch (e2) { st.devices = []; diag(e2, 'load.devices'); }
        return true;
      } catch (e) { diag(e, 'load'); st.ok = false; return false; }
      finally { st.loading = null; try { if (window.slMoreRefresh) slMoreRefresh(); } catch (e) { diag(e, 'load.more'); } }
    })();
    return st.loading;
  }
  function mgrEl() {
    let ov = $('ldMgrOverlay');
    if (ov) return ov;
    ov = document.createElement('div');
    ov.className = 'modal-overlay'; ov.id = 'ldMgrOverlay';
    ov.setAttribute('onclick', 'LD.closeManage(event)');
    ov.innerHTML = `<div class="ld-sheet" role="dialog" aria-modal="true" aria-labelledby="ldMgrTitle" onclick="event.stopPropagation()">
      <div class="picker-handle"></div>
      <button type="button" class="ld-x" onclick="LD.closeManage()" aria-label="关闭"><i class="ti ti-x"></i></button>
      <div class="ld-title" id="ldMgrTitle">主领账号</div>
      <div class="ld-sub">大家自己注册后，在这里确认「他是谁」，通过后才能选歌。名字要和排班表里的主领名字一致，这样才能对上他每周选的诗歌。</div>
      <div class="ld-mgr-body" id="ldMgrBody"></div>
      <datalist id="ldNameList"></datalist>
    </div>`;
    document.body.appendChild(ov);
    ov.firstElementChild.addEventListener('click', e => {
      const b = e.target.closest && e.target.closest('button[data-act]'); if (!b) return;
      act(b.dataset.act, b.dataset.id);
    });
    return ov;
  }
  function renderMgr() {
    const body = $('ldMgrBody'); if (!body) return;
    $('ldNameList').innerHTML = names().map(n => `<option value="${esc(n)}"></option>`).join('');
    if (st.missing) { body.innerHTML = `<div class="ld-empty"><i class="ti ti-database-off"></i>数据库还没有开通主领账号<small>请先在 Supabase 的 SQL Editor 里执行 supabase_leaders.sql</small></div>`; return; }
    if (!st.ok) { body.innerHTML = `<div class="ld-empty"><i class="ti ti-cloud-off"></i>读取失败，请检查网络后重试<small><button type="button" class="ld-btn" data-act="reload">重试</button></small></div>`; return; }
    if (!st.rows.length && !st.devices.length) { body.innerHTML = `<div class="ld-empty"><i class="ti ti-users"></i>还没有人注册，也没有设备绑定<small>主领可以在登录窗口里「注册主领账号」，或用共用账号登录后绑定名字</small></div>`; return; }
    const sec = (title, rows) => rows.length ? `<div class="ld-sec">${title} · ${rows.length}</div>` + rows.map(rowHtml).join('') : '';
    body.innerHTML = sec('待确认', st.rows.filter(r => r.status === 'pending'))
      + sec('已通过', st.rows.filter(r => r.status === 'approved'))
      + sec('已停用', st.rows.filter(r => r.status === 'rejected'))
      + (st.devices.length ? `<div class="ld-sec">共用账号绑定的设备 · ${st.devices.length}</div>` + st.devices.map(devHtml).join('') : '');
  }
  function ago(t) {
    const ms = Date.now() - new Date(t).getTime(); if (!isFinite(ms)) return '';
    const m = Math.floor(ms / 60000);
    return m < 2 ? '刚刚' : m < 60 ? m + ' 分钟前' : m < 1440 ? Math.floor(m / 60) + ' 小时前' : Math.floor(m / 1440) + ' 天前';
  }
  function devHtml(d) {
    return `<div class="ld-row approved"><div class="ld-row-h"><span class="ld-mail">${esc(d.leader_name)}</span><span class="ld-badge">${ago(d.last_seen)}用过</span></div>
      <div class="ld-row-m">绑定于 ${esc(String(d.bound_at || '').slice(0, 10))} · 设备 ${esc(String(d.device_id).slice(0, 8))}</div>
      <label class="ld-row-n"><span>名字</span><input type="text" list="ldNameList" maxlength="20" value="${esc(d.leader_name)}" data-dname="${esc(d.device_id)}"></label>
      <div class="ld-row-b"><button type="button" class="ld-btn" data-act="dev-rename" data-id="${esc(d.device_id)}">保存名字</button><button type="button" class="ld-btn warn" data-act="dev-unbind" data-id="${esc(d.device_id)}">解绑</button></div></div>`;
  }
  function rowHtml(r) {
    const inName = r.leader_name || r.requested_name || '';
    const known = names();
    const warn = inName && known.length && !known.includes(inName);
    const btns = r.status === 'pending'
      ? `<button type="button" class="ld-btn ok" data-act="approve" data-id="${esc(r.user_id)}"><i class="ti ti-check"></i>通过</button><button type="button" class="ld-btn" data-act="reject" data-id="${esc(r.user_id)}">拒绝</button>`
      : r.status === 'approved'
        ? `<button type="button" class="ld-btn" data-act="rename" data-id="${esc(r.user_id)}">保存名字</button><button type="button" class="ld-btn warn" data-act="reject" data-id="${esc(r.user_id)}">停用</button>`
        : `<button type="button" class="ld-btn ok" data-act="approve" data-id="${esc(r.user_id)}">重新通过</button><button type="button" class="ld-btn warn" data-act="remove" data-id="${esc(r.user_id)}">移除</button>`;
    return `<div class="ld-row ${esc(r.status)}" data-row="${esc(r.user_id)}">
      <div class="ld-row-h"><span class="ld-mail">${esc(r.email || '（无邮箱）')}</span><span class="ld-badge ${esc(r.status)}">${STATUS[r.status] || esc(r.status)}</span></div>
      <div class="ld-row-m">注册时选的名字：<b>${esc(r.requested_name || '未填')}</b>${warn ? ' · <span class="ld-warn">排班表里没有这个名字</span>' : ''}</div>
      <label class="ld-row-n"><span>确认为</span><input type="text" list="ldNameList" maxlength="20" value="${esc(inName)}" placeholder="主领名字（和排班表一致）" data-name="${esc(r.user_id)}"></label>
      <div class="ld-row-b">${btns}</div>
    </div>`;
  }
  async function act(a, id) {
    if (a === 'reload') { await load(); renderMgr(); return; }
    const c = client(); if (!c || !isAdmin) return;
    if (a === 'dev-rename' || a === 'dev-unbind') {
      const dev = st.devices.find(x => x.device_id === id); if (!dev) return;
      try {
        let q;
        if (a === 'dev-rename') {
          const nm = (document.querySelector(`#ldMgrBody input[data-dname="${CSS.escape(id)}"]`) || {}).value;
          if (!nm || !nm.trim()) { toast('名字不能为空'); return; }
          q = c.from('leader_devices').update({ leader_name: nm.trim().slice(0, 20) }).eq('device_id', id).select('device_id');
        } else {
          if (!(await slConfirm(`解绑「${dev.leader_name}」这台设备？解绑后他再打开要重新选名字。`, { okText: '解绑', danger: true }))) return;
          q = c.from('leader_devices').delete().eq('device_id', id).select('device_id');
        }
        const { data, error } = await q; if (error) throw error;
        if (!data || !data.length) throw new Error('没有权限');
        toast(a === 'dev-rename' ? '已保存名字' : '已解绑');
      } catch (e) { diag(e, 'act.dev'); toast('操作失败：' + (e.message || e), 4500); }
      await load(); renderMgr(); return;
    }
    const row = st.rows.find(r => r.user_id === id); if (!row) return;
    const inp = document.querySelector(`#ldMgrBody input[data-name="${CSS.escape(id)}"]`);
    const name = inp ? inp.value.trim() : '';
    let patch = null;
    if (a === 'approve' || a === 'rename') {
      if (!name) { toast('请先填好「确认为」的名字'); if (inp) inp.focus(); return; }
      const known = names();
      if (known.length && !known.includes(name) && !(await slConfirm(`排班表里没有叫「${name}」的主领，通过后他每周选的歌可能对不上历史记录。仍然通过？`, { okText: '仍然通过' }))) return;
      patch = { leader_name: name, status: 'approved' };
    } else if (a === 'reject') {
      if (!(await slConfirm(`${row.status === 'approved' ? '停用' : '拒绝'} ${row.email || ''}？他将不能再选歌。`, { okText: row.status === 'approved' ? '停用' : '拒绝' }))) return;
      patch = { status: 'rejected' };
    } else if (a === 'remove') {
      if (!(await slConfirm(`移除 ${row.email || ''} 的主领记录？（账号本身还在，需要的话他可以重新注册 / 重新登录触发申请）`, { okText: '移除', danger: true }))) return;
    }
    try {
      const q = patch ? c.from('leader_profiles').update(patch).eq('user_id', id).select('user_id') : c.from('leader_profiles').delete().eq('user_id', id).select('user_id');
      const { data, error } = await q;
      if (error) throw error;
      if (!data || !data.length) throw new Error('没有权限（请确认已执行 supabase_leaders.sql，并且你的账号在管理员名单里）');
      toast(a === 'approve' ? '✅ 已通过，他现在可以选歌了' : a === 'rename' ? '已保存名字' : a === 'remove' ? '已移除' : '已更新');
    } catch (e) { diag(e, 'act'); toast('操作失败：' + (e.message || e), 4500); }
    await load(); renderMgr();
  }
  async function openManage() {
    if (!isAdmin) { toast('需要管理员登录'); return; }
    mgrEl();
    $('ldMgrBody').innerHTML = '<div class="ld-empty"><i class="ti ti-loader-2 ld-spin"></i>读取中…</div>';
    $('ldMgrOverlay').classList.add('open');
    await load(); renderMgr();
  }
  function closeManage(e) {
    if (e && e.target !== e.currentTarget) return;
    const ov = $('ldMgrOverlay'); if (!ov) return;
    ov.classList.remove('open');
  }

  // ───────── 共用账号：绑定名字到这台设备 ─────────
  function bindEl() {
    let ov = $('ldBindOverlay');
    if (ov) return ov;
    ov = document.createElement('div');
    ov.className = 'modal-overlay'; ov.id = 'ldBindOverlay';
    ov.setAttribute('onclick', 'LD.closeBind(event)');
    ov.innerHTML = `<div class="ld-sheet" role="dialog" aria-modal="true" aria-labelledby="ldBindTitle" onclick="event.stopPropagation()">
      <div class="picker-handle"></div>
      <button type="button" class="ld-x" onclick="LD.closeBind()" aria-label="关闭"><i class="ti ti-x"></i></button>
      <div class="ld-title" id="ldBindTitle">你是哪一位？</div>
      <div class="ld-sub">选一次就好：名字会绑定在这台设备上，下次登录直接就是你，不用再选。<br>绑定后自己不能改，选错了请联系管理员解绑。</div>
      <label class="admin-login-field" style="margin-top:6px"><i class="ti ti-microphone-2"></i><select id="ldBindName" aria-label="我是谁"></select></label>
      <label class="admin-login-field" id="ldBindOtherWrap" hidden style="margin-top:12px"><i class="ti ti-pencil"></i><input id="ldBindOther" type="text" maxlength="20" placeholder="输入你的名字（和排班表一致）" autocomplete="off"></label>
      <div class="admin-login-error" id="ldBindErr" role="alert"></div>
      <button type="button" class="admin-login-submit" id="ldBindOk" style="margin-top:16px" onclick="LD.bind()">绑定到这台设备</button>
    </div>`;
    document.body.appendChild(ov);
    $('ldBindName').addEventListener('change', () => { $('ldBindOtherWrap').hidden = $('ldBindName').value !== '__other'; if (!$('ldBindOtherWrap').hidden) $('ldBindOther').focus(); });
    return ov;
  }
  function openBind() {
    if (!leaderInfo || leaderInfo.status !== 'unbound') return;
    bindEl();
    $('ldBindName').innerHTML = `<option value="">请选择：我是谁</option>` + names().map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('') + `<option value="__other">其他（自己填名字）</option>`;
    $('ldBindOtherWrap').hidden = true; $('ldBindErr').classList.remove('show');
    $('ldBindOverlay').classList.add('open');
  }
  function closeBind(e) {
    if (e && e.target !== e.currentTarget) return;
    const ov = $('ldBindOverlay'); if (ov) ov.classList.remove('open');
  }
  async function bind() {
    const c = client(); if (!c) { toast('无法连接 Supabase'); return; }
    let name = $('ldBindName').value;
    if (name === '__other') name = $('ldBindOther').value.trim();
    const err = $('ldBindErr');
    if (!name) { err.textContent = '请先选择你的名字'; err.classList.add('show'); return; }
    if (!(await slConfirm(`绑定为「${name}」？绑定后这台设备下次登录直接就是「${name}」，自己不能改。`, { okText: '确认绑定', danger: false }))) return;
    const btn = $('ldBindOk'); btn.disabled = true;
    try {
      const { data, error } = await c.rpc('leader_device_bind', { p_device: slDeviceId(), p_name: name });
      if (error) {
        const m = String(error.message || '');
        if (/leader_device_bind|PGRST202|42883/.test(m + (error.code || ''))) throw new Error('数据库还没升级：请管理员先在 Supabase 执行 supabase_leaders.sql');
        throw error;
      }
      const nm = String(data || name);
      leaderInfo = { status: 'approved', name: nm, requested: '', shared: true }; isLeader = true;
      try { localStorage.setItem('songlibRoleCache', JSON.stringify({ uid: (await c.auth.getSession()).data.session.user.id, role: 'leader', info: leaderInfo })); } catch (e) { diag(e, 'bind.cache'); }
      closeBind(); updateAdminUI();
      toast(`✅ 已绑定：${nm}，这台设备下次直接就是你`, 4000);
      if (songLibBindResume) { const r = songLibBindResume; songLibBindResume = null; songLibPickWeekSongs(r.wk || ''); }
    } catch (e) {
      diag(e, 'bind');
      err.textContent = String(e.message || e).replace(/^.*?exception:?\s*/i, ''); err.classList.add('show');
      if (/已经绑定为/.test(err.textContent)) setTimeout(async () => { await syncAuthState(); closeBind(); }, 1500);
    } finally { btn.disabled = false; }
  }

  // 登录状态变化：管理员登录后读一次待确认的人数（「⋯」上显示红点）
  function onAuth() {
    if (isAdmin) load(); else { st.rows = []; st.ok = false; }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && isAdmin) load(); });

  function init() {
    const tabs = $('ldTabs');
    if (tabs) tabs.addEventListener('click', e => { const b = e.target.closest('button[data-m]'); if (b) setMode(b.dataset.m); });
    const sel = $('ldRegName'); if (sel) sel.addEventListener('change', onNameChange);
    setMode('login');
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();

  window.LD = {
    names, weekLeaders, history, historyWeeks, canEditWeek, pickFilterHtml, openHistory, closeHistory,
    setMode, submit, onAuth, pendingCount, openManage, closeManage, reload: load, openBind, closeBind, bind,
  };
})();
