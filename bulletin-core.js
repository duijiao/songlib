/* 诗歌库：主日周报 · 核心逻辑（浏览器和 Node 自动化测试共用，不依赖页面）
 *  - 固定模板（教会名称、主日聚会时间、周间聚会）集中在 TEMPLATE 里维护，渲染函数只读它；
 *  - 每周数据从排班表同一行 church_app_state 读取（只读，不回写）：
 *      sermon_themes_by_date   → 讲道主题
 *      sermon_passages_by_date → 讲道经文（书卷缩写 + 章节）
 *      sermon_by_date          → 证道讲员
 *      schedule_data[日期]      → role === '主领' 的 persons（排除 leavePersons）→ 敬拜主领
 *      song_data[日期]          → 本周敬拜诗歌（数组顺序 = 唱的顺序）
 *    主理（和「敬拜主领」是两个人、两个字段，不会混用）：
 *      ① schedule_data[日期] 里 role === '主理' → ② 排班表「主理名单（轮流）」rotation_config.leader 按起始日期推算
 *      → ③ 管理系统 worship_data[日期].host → ④ 管理系统「主理轮值」按基准日期推算；
 *    祷告：① 排班表「祷告名单（轮流）」rotation_config.prayer 按起始日期推算 → ② 管理系统 worship_data[日期].prayer → ③ 管理系统「祷告轮值」；
 *    证道（含下周证道）：sermon_by_date[日期]，「待上传」不算；
 *    晚餐服侍 / 服侍小组 / 小组人员：来自管理系统的 dinner_settings（小组轮值：基准周 + 每周轮到哪一组），
 *      由 bulletin.js 从管理系统云端读进 state.dinner_settings / state.mgmt_host_by_date / state.rota_settings；
 *  - buildBulletin() 生成一份独立快照（深拷贝 + 冻结），之后排班或模板怎么改都不影响它；
 *  - 四个逻辑页面用 Canvas 画（单位 pt，A5 竖版 148.5 × 210 mm），三种 PDF 模式只是不同的拼版方式。
 *  - 歌谱附页：本周每首有谱图的歌占一页（逻辑页 5、6、7…），连同标记 / 涂改一起画；教歌用「教歌」标签单独标注。
 *    打印版附页拼成 A4 横向：每 4 首一张纸，正面 [1 | 3]、背面 [4 | 2]，沿中线裁开后每半张正反面各一首。
 * 对外：浏览器里是 window.BLCore；Node 里 module.exports。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BLCore = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const TZ = 'America/Sao_Paulo';
  const SCHEMA = 'sonlib-bulletin/1';

  // ═════════════ 固定模板（只在这里维护）═════════════
  function deepFreeze(o) {
    if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.keys(o).forEach(k => deepFreeze(o[k])); }
    return o;
  }
  const TEMPLATE = deepFreeze({
    version: 1,
    churchName: '巴西华人基督教会',
    titleZh: '主日崇拜周报',
    titleEn: 'SUNDAY WORSHIP BULLETIN',
    sundaySchedule: [
      { time: '14:00–14:15', item: '赞美诗歌学唱' },
      { time: '14:15–14:30', item: '会前祷告' },
      { time: '14:30–16:30', item: '聚会' },
      { time: '16:30–17:30', item: '爱宴及卫生整理' },
      { time: '17:30–19:00', item: '团契' },
    ],
    weekly: [
      { day: '周五', items: [{ time: '19:00–20:30', item: '祷告会' }] },
      {
        day: '周六', items: [
          { time: '15:00–16:30', item: '敬拜赞美练习' },
          { time: '16:30–18:00', item: '诗班练习' },
          { time: '18:00–19:00', item: '晚餐' },
          { time: '19:00–20:30', item: '查经聚会' },
        ],
      },
    ],
  });

  // ═════════════ 日期（全部按 America/Sao_Paulo）═════════════
  const WEEK_ZH = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  const pad2 = n => String(n).padStart(2, '0');
  function todayInTZ(now, tz) {
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: tz || TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now || new Date());
    const g = t => (p.find(x => x.type === t) || {}).value;
    return `${g('year')}-${g('month')}-${g('day')}`;
  }
  // 'YYYY-MM-DD' → UTC 正午的 Date（只做日历运算，不受本机时区 / 夏令时影响）
  function parseKey(k) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(k || ''));
    if (!m) return null;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12));
    return (d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3]) ? d : null;
  }
  const keyOf = d => `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  function isDateKey(k) { return !!parseKey(k); }
  function addDays(k, n) { const d = parseKey(k); if (!d) throw new Error('bad date ' + k); d.setUTCDate(d.getUTCDate() + n); return keyOf(d); }
  function weekdayOf(k) { const d = parseKey(k); return d ? d.getUTCDay() : -1; }
  function sundayOnOrAfter(k) { return addDays(k, (7 - weekdayOf(k)) % 7); }
  // 本周主日：今天（圣保罗时间）是主日就是今天，否则是接下来的第一个主日（和诗歌库首页「本周」规则一致）
  function currentSunday(now) { return sundayOnOrAfter(todayInTZ(now)); }
  function nextWeekKey(k) { return addDays(k, 7); }
  function dateZh(k) { const d = parseKey(k); return d ? `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日` : ''; }
  function dateShort(k) { const d = parseKey(k); return d ? `${d.getUTCMonth() + 1}月${d.getUTCDate()}日` : ''; }
  function weekdayZh(k) { return WEEK_ZH[weekdayOf(k)] || ''; }

  // ═════════════ 数据读取（只读）═════════════
  const BOOKS = {
    gen: '创世记', exo: '出埃及记', lev: '利未记', num: '民数记', deu: '申命记', jos: '约书亚记', jdg: '士师记', rut: '路得记',
    '1sa': '撒母耳记上', '2sa': '撒母耳记下', '1ki': '列王纪上', '2ki': '列王纪下', '1ch': '历代志上', '2ch': '历代志下',
    ezr: '以斯拉记', neh: '尼希米记', est: '以斯帖记', job: '约伯记', psa: '诗篇', pro: '箴言', ecc: '传道书', sng: '雅歌',
    isa: '以赛亚书', jer: '耶利米书', lam: '耶利米哀歌', ezk: '以西结书', dan: '但以理书', hos: '何西阿书', jol: '约珥书',
    amo: '阿摩司书', oba: '俄巴底亚书', jon: '约拿书', mic: '弥迦书', nam: '那鸿书', hab: '哈巴谷书', zep: '西番雅书',
    hag: '哈该书', zec: '撒迦利亚书', mal: '玛拉基书', mat: '马太福音', mar: '马可福音', luk: '路加福音', joh: '约翰福音',
    act: '使徒行传', rom: '罗马书', '1co': '哥林多前书', '2co': '哥林多后书', gal: '加拉太书', eph: '以弗所书', phi: '腓立比书',
    col: '歌罗西书', '1th': '帖撒罗尼迦前书', '2th': '帖撒罗尼迦后书', '1ti': '提摩太前书', '2ti': '提摩太后书', tit: '提多书',
    phm: '腓利门书', heb: '希伯来书', jas: '雅各书', '1pe': '彼得前书', '2pe': '彼得后书', '1jn': '约翰一书', '2jn': '约翰二书',
    '3jn': '约翰三书', jud: '犹大书', rev: '启示录',
  };
  // 去掉控制字符、统一空白；不截断（长度由排版自动换行 / 缩字处理，放不下会报警）
  function clean(v) {
    if (v == null) return '';
    return String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏‪-‮⁦-⁩]/g, '').replace(/\r\n?/g, '\n').trim();
  }
  const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
  function passageText(list) {
    if (!Array.isArray(list)) return '';
    return list.filter(x => x && x.bookAbbr).map(x => {
      const start = Number(x.verseStart) || 1, end = Math.max(start, Number(x.verseEnd) || start);
      const ch = Number(x.chapter) || clean(x.chapter);
      return `${BOOKS[String(x.bookAbbr).toLowerCase()] || clean(x.bookAbbr)} ${ch}:${start}${end !== start ? '-' + end : ''}`;
    }).join('；');
  }
  function byDate(state, field, date) { const o = state && state[field]; return isObj(o) ? o[date] : undefined; }
  function preacherOf(state, date) {
    const p = clean(byDate(state, 'sermon_by_date', date));
    return /待上传/.test(p) ? '' : p;   // 和 suggest.js 一致：「待上传」是占位，不当作人名
  }
  // schedule_data[date] 里某个岗位的人（请假的人不算）
  function rolePersons(state, date, role) {
    const list = byDate(state, 'schedule_data', date);
    if (!Array.isArray(list)) return { names: [], leave: [] };
    const sh = list.find(s => s && s.role === role);
    if (!sh) return { names: [], leave: [] };
    const all = (Array.isArray(sh.persons) && sh.persons.length ? sh.persons : String(sh.name || '').split('/')).map(clean).filter(Boolean);
    const leave = new Set((Array.isArray(sh.leavePersons) ? sh.leavePersons : []).map(clean));
    return { names: all.filter(n => !leave.has(n)), leave: all.filter(n => leave.has(n)) };
  }
  // ── 主理（host）：和「敬拜主领」严格分开，岗位名必须完全等于「主理」──
  const HOST_ROLES = ['主理', '主理人'];
  const WEEK_MS = 7 * 86400000;
  function weeksBetween(baseKey, targetKey) {
    const a = parseKey(baseKey), b = parseKey(targetKey);
    return a && b ? Math.round((b - a) / WEEK_MS) : null;
  }
  // 排班表的轮流名单 { base, list }：和排班表 getRotationPerson 同一算法（按周数取模）
  function rotationPerson(cfg, date) {
    const list = isObj(cfg) && Array.isArray(cfg.list) ? cfg.list.map(clean).filter(Boolean) : [];
    const wk = list.length && cfg.base ? weeksBetween(cfg.base, date) : null;
    return wk == null ? '' : list[((wk % list.length) + list.length) % list.length];
  }
  const rotCfg = (state, k) => (state && isObj(state.rotation_config) ? state.rotation_config[k] : null);
  const SKIP_PLACEHOLDER = /待填写|待上传|^暂无$/;
  // 返回 { names:[], leave:[], from:'schedule'|'rotation'|'worship'|'rota'|'' }
  function hostOf(state, date) {
    state = state || {};
    const list = byDate(state, 'schedule_data', date);
    if (Array.isArray(list)) {
      const sh = list.find(x => x && HOST_ROLES.includes(clean(x.role)));
      if (sh) {
        const all = (Array.isArray(sh.persons) && sh.persons.length ? sh.persons : String(sh.name || '').split('/')).map(clean).filter(Boolean);
        const leave = new Set((Array.isArray(sh.leavePersons) ? sh.leavePersons : []).map(clean));
        const names = all.filter(n => !leave.has(n));
        if (names.length || all.length) return { names, leave: all.filter(n => leave.has(n)), from: 'schedule' };
      }
    }
    const rp = rotationPerson(rotCfg(state, 'leader'), date);   // 排班表「主理名单（轮流）」
    if (rp) return { names: [rp], leave: [], from: 'rotation' };
    const w = clean(byDate(state, 'mgmt_host_by_date', date));
    if (w && !SKIP_PLACEHOLDER.test(w)) return { names: w.split(/[\/、,，]/).map(clean).filter(Boolean), leave: [], from: 'worship' };
    const rota = isObj(state.rota_settings) ? state.rota_settings.host : null;
    const persons = rota && Array.isArray(rota.persons) ? rota.persons.map(clean).filter(Boolean) : [];
    const wk = persons.length && rota.baseDate ? weeksBetween(rota.baseDate, date) : null;
    if (wk != null) return { names: [persons[((wk % persons.length) + persons.length) % persons.length]], leave: [], from: 'rota' };
    return { names: [], leave: [], from: '' };
  }
  // ── 祷告：排班表「祷告名单（轮流）」→ 管理系统排班里的祷告 → 管理系统祷告轮值 ──
  function prayerOf(state, date) {
    state = state || {};
    const rp = rotationPerson(rotCfg(state, 'prayer'), date);
    if (rp) return rp;
    const w = clean(byDate(state, 'mgmt_prayer_by_date', date));
    if (w && !SKIP_PLACEHOLDER.test(w)) return w;
    const rota = isObj(state.rota_settings) ? state.rota_settings.prayer : null;
    return rotationPerson(rota ? { base: rota.baseDate, list: rota.persons } : null, date);
  }
  // ── 晚餐服侍：管理系统 dinner_settings = { groups:[{name, members:[]}], baseDate }，每周轮一组 ──
  function dinnerOf(state, date) {
    const ds = state && state.dinner_settings;
    const groups = isObj(ds) && Array.isArray(ds.groups) ? ds.groups.filter(g => isObj(g)) : [];
    if (!groups.length) return null;
    const wk = ds.baseDate ? weeksBetween(ds.baseDate, date) : 0;   // 没设基准周时和管理系统一致：第 1 组
    const n = groups.length, i = (((wk == null ? 0 : wk) % n) + n) % n, g = groups[i];
    return { order: i + 1, total: n, name: clean(g.name) || `第${i + 1}组`, members: (Array.isArray(g.members) ? g.members : []).map(clean).filter(Boolean) };
  }
  // 全部晚餐服侍组 + 本周 / 下周轮到第几组（idx 从 0 起；没有名单时 groups 为空、idx 为 -1）
  function dinnerAll(state, date) {
    const ds = state && state.dinner_settings;
    const groups = isObj(ds) && Array.isArray(ds.groups) ? ds.groups.filter(g => isObj(g)) : [];
    const n = groups.length;
    if (!n) return { groups: [], thisIdx: -1, nextIdx: -1 };
    const at = d => { const wk = ds.baseDate ? weeksBetween(ds.baseDate, d) : 0; return (((wk == null ? 0 : wk) % n) + n) % n; };
    return {
      groups: groups.map((g, i) => ({ order: i + 1, name: clean(g.name) || `第${i + 1}组`, members: (Array.isArray(g.members) ? g.members : []).map(clean).filter(Boolean) })),
      thisIdx: at(date), nextIdx: at(nextWeekKey(date)),
    };
  }
  function songsOf(state, date) {
    const list = byDate(state, 'song_data', date);
    if (!Array.isArray(list)) return [];
    return list.filter(x => x && clean(x.title)).map(x => withScore(state, { title: clean(x.title), teach: !!x.teach }, x));
  }
  // 给一首歌补上谱图地址和标记：优先用排班里这一周选定的谱，没有就问 state.resolveSrc（页面提供，取诗歌库里的第一张谱）
  const isHttp = u => /^https?:\/\//i.test(u || '');
  function withScore(state, o, raw) {
    let src = clean(raw && raw.src);
    if (!isHttp(src) && state && typeof state.resolveSrc === 'function') { try { src = clean(state.resolveSrc(o.title)); } catch (e) { src = ''; } }
    if (isHttp(src)) {
      o.src = src;
      if (raw && isObj(raw.marks) && Object.keys(raw.marks).length) o.marks = raw.marks;
    }
    return o;
  }
  // 从排班数据自动读取（只读取已确认含义的字段）
  function extractAuto(state, date) {
    const next = nextWeekKey(date);
    const lead = rolePersons(state, date, '主领');
    const host = hostOf(state, date), nextHost = hostOf(state, next), dinner = dinnerOf(state, next);
    return {
      dinnerAll: dinnerAll(state, date),
      thisWeek: {
        presider: host.names.join('、'),
        prayer: prayerOf(state, date),
        sermonTitle: clean(byDate(state, 'sermon_themes_by_date', date)),
        preacher: preacherOf(state, date),
        scripture: passageText(byDate(state, 'sermon_passages_by_date', date)),
        worshipLeader: lead.names.join('、'),
        songs: songsOf(state, date),
      },
      nextWeek: {
        preacher: preacherOf(state, next),
        sermonTitle: clean(byDate(state, 'sermon_themes_by_date', next)),
        scripture: passageText(byDate(state, 'sermon_passages_by_date', next)),
        presider: nextHost.names.join('、'),
        prayer: prayerOf(state, next),
        dinner: dinner ? `第 ${dinner.order} 组（共 ${dinner.total} 组轮值）` : '',
        serviceGroup: dinner ? dinner.name : '',
        groupMembers: dinner ? dinner.members.join('、') : '',
      },
      leaveNotes: [].concat(
        lead.leave.length ? [`本周主领 ${lead.leave.join('、')} 已请假`] : [],
        host.leave.length ? [`本周主理 ${host.leave.join('、')} 已请假`] : [],
        nextHost.leave.length ? [`下周主理 ${nextHost.leave.join('、')} 已请假`] : []
      ),
    };
  }

  // 字段登记表：标签、来源、是否必填（缺失时提示）。UI 编辑区、缺失提示、来源标记都由它生成。
  const FIELDS = [
    { key: 'thisWeek.sermonTitle', label: '讲道主题', src: 'sermon_themes_by_date', req: true },
    { key: 'thisWeek.preacher', label: '证道讲员', src: 'sermon_by_date', req: true },
    { key: 'thisWeek.scripture', label: '讲道经文', src: 'sermon_passages_by_date', req: true },
    { key: 'thisWeek.coverVerse', label: '封面经文（经文内容）', src: null, req: false, multi: true, hint: '可选。留空时封面只显示讲道经文出处' },
    { key: 'thisWeek.coverVerseRef', label: '封面经文出处', src: null, req: false, hint: '留空时用讲道经文' },
    { key: 'thisWeek.presider', label: '主理', src: 'schedule_data · 主理 / rotation_config · 主理名单', req: true, hint: '和敬拜主领是两个人' },
    { key: 'thisWeek.prayer', label: '祷告', src: 'rotation_config · 祷告名单', req: true },
    { key: 'thisWeek.worshipLeader', label: '敬拜主领', src: 'schedule_data · 主领', req: true, hint: '和主理是两个人' },
    { key: 'thisWeek.songs', label: '本周敬拜诗歌', src: 'song_data', req: true, list: true, hint: '一行一首，按演唱顺序' },
    { key: 'nextWeek.preacher', label: '下周证道', src: 'sermon_by_date', req: true },
    { key: 'nextWeek.presider', label: '下周主理', src: 'schedule_data · 主理 / rotation_config · 主理名单', req: true },
    { key: 'nextWeek.prayer', label: '下周祷告', src: 'rotation_config · 祷告名单', req: true },
    { key: 'nextWeek.dinner', label: '下周晚餐服侍', src: 'dinner_settings（管理系统）', req: true },
    { key: 'nextWeek.serviceGroup', label: '下周服侍小组', src: 'dinner_settings（管理系统）', req: true },
    { key: 'nextWeek.groupMembers', label: '下周小组人员', src: 'dinner_settings（管理系统）', req: true, multi: true },
    { key: 'notices', label: '特别通知', src: null, req: false, list: true, hint: '可选，一行一条' },
  ];
  const getPath = (o, k) => k.split('.').reduce((a, p) => (a == null ? undefined : a[p]), o);
  function setPath(o, k, v) { const ps = k.split('.'); let c = o; ps.slice(0, -1).forEach(p => { if (!isObj(c[p])) c[p] = {}; c = c[p]; }); c[ps[ps.length - 1]] = v; }
  function isEmpty(v) { return Array.isArray(v) ? v.length === 0 : !clean(v); }
  // 手动补充：列表字段在界面里是「一行一项」的文本
  function normEdit(f, v) {
    if (f.list) {
      const arr = Array.isArray(v) ? v : String(v == null ? '' : v).split('\n');
      const out = arr.map(x => (isObj(x) ? x : clean(x))).filter(x => (isObj(x) ? clean(x.title) : x));
      // 本周诗歌：行尾写「（教歌）」或「（学唱）」会标成教歌
      const TEACH_SUFFIX = /\s*[（(]\s*(教歌|学唱)\s*[)）]\s*$/;
      return f.key === 'thisWeek.songs' ? out.map(x => {
        if (isObj(x)) return Object.assign({}, x, { title: clean(x.title), teach: !!x.teach });
        const t = TEACH_SUFFIX.test(x);
        return { title: clean(x.replace(TEACH_SUFFIX, '')), teach: t };
      }).filter(x => x.title) : out.map(x => (isObj(x) ? clean(x.title) : x));
    }
    return clean(v);
  }

  /* 生成周报快照
   * state：church_app_state 那一行（只用到上面列出的字段）；edits：{ 'thisWeek.presider': '…', … } 本周报的手动补充
   * 返回的对象已深拷贝并冻结，作为「历史周报」保存后不会再随排班变化。 */
  function buildBulletin(state, date, edits, opts) {
    if (!isDateKey(date)) throw new Error('日期格式应为 YYYY-MM-DD：' + date);
    opts = opts || {};
    edits = isObj(edits) ? edits : {};
    const auto = extractAuto(state || {}, date);
    const b = {
      schema: SCHEMA,
      id: opts.id || '',
      date, nextDate: nextWeekKey(date),
      weekday: weekdayZh(date), isSunday: weekdayOf(date) === 0,
      generatedAt: opts.now ? new Date(opts.now).toISOString() : new Date().toISOString(),
      template: JSON.parse(JSON.stringify(opts.template || TEMPLATE)),
      logo: { mode: opts.logoMode === 'logo' && opts.logoUrl ? 'logo' : 'cross', url: opts.logoMode === 'logo' ? clean(opts.logoUrl) : '' },
      test: !!(opts.test || (state && state.__test)),
      thisWeek: {}, nextWeek: {}, notices: [], dinner: JSON.parse(JSON.stringify(auto.dinnerAll)),
      sources: {}, missing: [], notes: auto.leaveNotes.slice(),
    };
    FIELDS.forEach(f => {
      const manual = Object.prototype.hasOwnProperty.call(edits, f.key) ? normEdit(f, edits[f.key]) : undefined;
      const autoV = f.src ? getPath(auto, f.key) : undefined;
      let v, src;
      if (manual !== undefined && !isEmpty(manual)) {
        v = manual; src = 'manual';
        if (f.key === 'thisWeek.songs') {   // 手动改过歌单：同名的歌沿用排班里的谱图 / 标记 / 教歌，其余尝试从诗歌库找谱
          const am = new Map(auto.thisWeek.songs.map(s => [s.title, s]));
          v = v.map(s => { const a = am.get(s.title); return a ? Object.assign({}, s, { teach: s.teach || a.teach }, a.src ? { src: a.src } : {}, a.marks ? { marks: a.marks } : {}) : withScore(state, s, null); });
        }
      }
      else if (autoV !== undefined && !isEmpty(autoV)) { v = autoV; src = 'auto'; }
      else { v = f.list ? [] : ''; src = 'missing'; }
      setPath(b, f.key, JSON.parse(JSON.stringify(v)));
      b.sources[f.key] = src;
      if (src === 'missing' && f.req) b.missing.push(f.label);
    });
    b.nextWeek.sermonTitle = auto.nextWeek.sermonTitle;   // 下周证道的主题 / 经文：有就印在「下周服侍」里，没有不算缺失
    b.nextWeek.scripture = auto.nextWeek.scripture;
    if (!b.isSunday) b.notes.push(`所选日期 ${dateZh(date)} 是${b.weekday}，不是主日`);
    return deepFreeze(b);
  }
  function cloneSnapshot(b) { return deepFreeze(JSON.parse(JSON.stringify(b))); }
  function validSnapshot(o) {
    return isObj(o) && o.schema === SCHEMA && isDateKey(o.date) && isObj(o.template) && isObj(o.thisWeek) && isObj(o.nextWeek)
      && Array.isArray(o.template.sundaySchedule) && Array.isArray(o.template.weekly);
  }

  // ═════════════ 排版（Canvas，单位 pt）═════════════
  const PT = 72 / 25.4;
  const PW = 148.5 * PT, PH = 210 * PT;               // 逻辑页 = A4 横向的一半
  const MX = 13 * PT, MT = 15 * PT, MB = 13 * PT;     // 左右（含折线一侧）13mm，折线两侧合计 26mm 安全距离
  const CW = PW - 2 * MX;
  const FOOT_Y = PH - 7.5 * PT;                       // 页码基线
  const LIMIT = PH - MB;                              // 正文最低到这里
  const C = { green: '#1E5A3C', line: '#8FB09D', text: '#1B1C1B', muted: '#454D47', faint: '#6B746E', rule: '#CCD4CF', warn: '#B4561E', red: '#C62828', redBg: '#FDECEA' };
  const SANS = '"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC","Noto Sans SC","Source Han Sans SC","WenQuanYi Micro Hei",sans-serif';

  // 行首禁则：这些标点不放在行首；行尾禁则：开括号不放在行尾
  const NO_START = /^[，。、；：！？）》」』】〉”’,.;:!?)\]}%…·—–-]$/;
  const NO_END = /^[（《「『【〈“‘(\[{]$/;
  function tokenize(s) {
    const out = []; const re = /[A-Za-z0-9À-ɏ'’.\-:]+|\s+|[\s\S]/gu; let m;
    while ((m = re.exec(s))) out.push(m[0]);
    return out;
  }
  // 自动换行：中文按字、英文按词；过长的单词硬拆。返回行数组（不截断任何文字）
  function wrap(g, text, maxW) {
    const lines = [];
    String(text == null ? '' : text).split('\n').forEach(para => {
      const toks = tokenize(para); let line = '';
      const push = () => { lines.push(line.replace(/\s+$/, '')); line = ''; };
      for (let i = 0; i < toks.length; i++) {
        let t = toks[i];
        if (!line && /^\s+$/.test(t)) continue;
        if (g.measureText(line + t).width <= maxW) { line += t; continue; }
        if (line && NO_START.test(t) && g.measureText(line + t).width <= maxW * 1.06) { line += t; continue; }   // 标点挤进本行
        if (!line) {   // 一个词就超宽：硬拆
          let part = '';
          for (const ch of t) { if (part && g.measureText(part + ch).width > maxW) { lines.push(part); part = ''; } part += ch; }
          line = part; continue;
        }
        const last = line.slice(-1);
        if (NO_END.test(last) && line.length > 1) { line = line.slice(0, -1); push(); line = last; i--; continue; }
        push(); i--;
      }
      if (line || !lines.length || para === '') push();
    });
    return lines;
  }

  // 画笔：dry=true 时只量尺寸不画（用来试排、判断是否放得下）
  function Pen(g, dry, k) {
    this.g = g; this.dry = !!dry; this.k = k || 1; this.maxY = 0;
  }
  Pen.prototype.font = function (size, weight) { this.g.font = `${weight || 400} ${(size * this.k).toFixed(2)}px ${SANS}`; return size * this.k; };
  Pen.prototype.mark = function (y) { if (y > this.maxY) this.maxY = y; };
  Pen.prototype.text = function (s, x, y, o) {
    o = o || {}; const g = this.g;
    const sz = this.font(o.size || 10, o.weight);
    const sp = (o.spacing || 0) * this.k;
    let w = sp ? [...s].reduce((a, ch) => a + g.measureText(ch).width + sp, -sp) : g.measureText(s).width;
    let x0 = x; if (o.align === 'center') x0 = x - w / 2; else if (o.align === 'right') x0 = x - w;
    if (!this.dry) {
      g.fillStyle = o.color || C.text; g.textAlign = 'left'; g.textBaseline = 'alphabetic';
      if (sp) { let cx = x0; for (const ch of s) { g.fillText(ch, cx, y); cx += g.measureText(ch).width + sp; } }
      else g.fillText(s, x0, y);
    }
    if (!o.noMark) this.mark(y + sz * 0.25);
    return w;
  };
  // 多行文字：返回占用高度。o.lh 行距倍数
  Pen.prototype.para = function (s, x, y, maxW, o) {
    o = o || {}; const sz = this.font(o.size || 10, o.weight);
    const lines = wrap(this.g, s, maxW); const lh = sz * (o.lh || 1.45);
    lines.forEach((ln, i) => {
      const yy = y + sz + i * lh;
      const ax = o.align === 'center' ? x + maxW / 2 : x;
      this.text(ln, ax, yy, Object.assign({}, o, { align: o.align }));
    });
    return { h: sz + (lines.length - 1) * lh + sz * 0.3, lines: lines.length };
  };
  Pen.prototype.line = function (x1, y1, x2, y2, o) {
    o = o || {};
    if (!this.dry) {
      const g = this.g; g.save(); g.strokeStyle = o.color || C.line; g.lineWidth = o.w || 0.6;
      if (o.dash) g.setLineDash(o.dash); g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke(); g.restore();
    }
    this.mark(Math.max(y1, y2));
  };
  // 缺失信息：画一条浅色下划线留给手写，不编造内容
  Pen.prototype.blank = function (x, y, w) { this.line(x, y + 2, x + w, y + 2, { color: C.rule, w: 0.6 }); };
  // 圆角实心标签（如「教歌」）：x 是左边（o.align='right' 时是右边），yBase 是旁边正文的基线
  function roundRectPath(g, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    g.beginPath(); g.moveTo(x + r, y); g.lineTo(x + w - r, y); g.arcTo(x + w, y, x + w, y + r, r);
    g.lineTo(x + w, y + h - r); g.arcTo(x + w, y + h, x + w - r, y + h, r);
    g.lineTo(x + r, y + h); g.arcTo(x, y + h, x, y + h - r, r);
    g.lineTo(x, y + r); g.arcTo(x, y, x + r, y, r); g.closePath();
  }
  Pen.prototype.pill = function (s, x, yBase, o) {
    o = o || {}; const g = this.g, k = this.k;
    const sz = this.font(o.size || 8.5, 700), padX = 4.5 * k, h = sz * 1.62;
    const w = g.measureText(s).width + 2 * padX;
    const x0 = o.align === 'right' ? x - w : x, top = yBase - sz * 1.22;
    if (!this.dry) {
      g.save(); g.fillStyle = o.bg || C.green; roundRectPath(g, x0, top, w, h, h / 2); g.fill();
      g.fillStyle = o.color || '#fff'; g.textAlign = 'left'; g.textBaseline = 'alphabetic'; g.fillText(s, x0 + padX, top + h * 0.5 + sz * 0.36); g.restore();
    }
    this.mark(top + h);
    return w;
  };

  // ── 公共部件 ──
  function header(p, title, sub) {
    const y = MT + 14 * p.k;
    p.text(title, MX, y, { size: 15, weight: 700, color: C.green, spacing: 1 });
    if (sub) p.text(sub, PW - MX, y, { size: 9.5, color: C.muted, align: 'right' });
    const ly = y + 7 * p.k;
    p.line(MX, ly, PW - MX, ly, { color: C.green, w: 0.9 });
    return ly + 12 * p.k;
  }
  function section(p, title, y, extra) {
    p.text(title, MX, y + 10 * p.k, { size: 11.5, weight: 700, color: C.green });
    if (extra) p.text(extra, PW - MX, y + 10 * p.k, { size: 9.5, color: C.muted, align: 'right' });
    p.line(MX, y + 15 * p.k, PW - MX, y + 15 * p.k, { color: C.line, w: 0.4 });
    return y + 23 * p.k;
  }
  // 「标签：内容」一行（内容可换行）；缺失画下划线
  function row(p, label, value, y, o) {
    o = o || {};
    const lw = (o.labelW || 52) * p.k, size = o.size || 10.5;
    p.text(label, MX, y + size * p.k, { size: 9.5, color: C.muted, weight: 500 });
    const vx = MX + lw, vw = CW - lw;
    let h;
    if (isEmpty(value)) { p.blank(vx, y + size * p.k, Math.min(vw, 150)); h = size * p.k * 1.25; }
    else h = p.para(String(value), vx, y, vw, { size, weight: o.weight || 500, lh: 1.4 }).h;
    return y + Math.max(h, size * p.k * 1.25) + (o.gap != null ? o.gap : 6.5) * p.k;
  }
  function footer(p, n, b, label) {
    p.text(label || pad2(n), PW / 2, FOOT_Y, { size: 9, color: C.faint, align: 'center', spacing: 1, noMark: true });
    if (b.test) p.text('测试样本 TEST · 非正式周报', PW / 2, 9 * PT, { size: 8, color: C.warn, align: 'center', noMark: true });
  }
  function timeTable(p, items, y, o) {
    o = o || {};
    const tw = 76 * p.k;
    items.forEach(it => {
      p.text(it.time, MX + (o.indent || 0), y + 10 * p.k, { size: 10, color: C.muted, weight: 500 });
      let h = p.para(it.item, MX + (o.indent || 0) + tw, y, CW - tw - (o.indent || 0), { size: 10.5, weight: 500, lh: 1.35 }).h;
      const note = o.note ? o.note(it) : '';
      if (note) h += 1.5 * p.k + p.para(note, MX + (o.indent || 0) + tw, y + h + 1.5 * p.k, CW - tw - (o.indent || 0), { size: 9.5, weight: 600, color: C.green, lh: 1.3 }).h;
      y += Math.max(h, 12 * p.k) + 4.5 * p.k;
    });
    return y;
  }

  const teachOf = b => (b.thisWeek.songs || []).filter(s => s && s.teach).map(s => s.title);
  // 有谱图的歌（按演唱顺序），no = 这首歌在本周诗歌里的序号；每首占一页歌谱附页
  function scoreItems(b) { return (b.thisWeek.songs || []).map((s, i) => ({ s, no: i + 1 })).filter(x => x.s && x.s.src); }

  // ── 第 1 页：封面 ──
  function page1(p, b, assets) {
    const T = b.template, cx = PW / 2, k = p.k;
    let y = MT + 12;
    p.text(T.churchName, cx, y, { size: 11, weight: 500, color: C.green, align: 'center', spacing: 3 });
    // LOGO / 十字架
    const box = 21 * PT * Math.min(1, k + 0.1), top = y + 14;
    const logo = assets && assets.logo;
    if (b.logo.mode === 'logo' && logo && logo.width) {
      const s = Math.min(box / logo.width, box / logo.height), w = logo.width * s, h = logo.height * s;
      if (!p.dry) p.g.drawImage(logo, cx - w / 2, top + (box - h) / 2, w, h);
      p.mark(top + box);
    } else {
      const ch = box, cw = box * 0.62, bar = Math.max(2, box * 0.075);
      if (!p.dry) {
        const g = p.g; g.save(); g.fillStyle = C.green;
        g.fillRect(cx - bar / 2, top, bar, ch);
        g.fillRect(cx - cw / 2, top + ch * 0.3 - bar / 2, cw, bar);
        g.restore();
      }
      p.mark(top + box);
    }
    y = top + box + 34 * k;
    p.text(T.titleZh, cx, y, { size: 25, weight: 700, color: C.green, align: 'center', spacing: 4 });
    y += 16 * k;
    p.text(T.titleEn, cx, y, { size: 8.5, weight: 500, color: C.muted, align: 'center', spacing: 2.2 });
    y += 12 * k;
    p.line(cx - 15 * PT, y, cx + 15 * PT, y, { color: C.green, w: 0.8 });
    y += 22 * k;
    p.text(dateZh(b.date), cx, y, { size: 13, weight: 600, align: 'center', spacing: 1 });
    y += 16 * k;
    p.text(b.weekday + (b.isSunday ? ' · 主日' : ''), cx, y, { size: 10.5, color: C.muted, align: 'center', spacing: 2 });
    y += 26 * k;
    // 讲道主题 + 讲员
    p.text('讲道主题', cx, y, { size: 9.5, color: C.muted, align: 'center', spacing: 2 });
    y += 6 * k;
    const tw = CW - 20;
    if (isEmpty(b.thisWeek.sermonTitle)) { p.blank(cx - 70, y + 16 * k, 140); y += 22 * k; }
    else y += p.para(b.thisWeek.sermonTitle, MX + 10, y, tw, { size: 15, weight: 700, align: 'center', lh: 1.35 }).h + 4 * k;
    y += 8 * k;
    if (isEmpty(b.thisWeek.preacher)) { p.text('证道', cx - 40, y + 10 * k, { size: 9.5, color: C.muted, align: 'right' }); p.blank(cx - 32, y + 10 * k, 80); y += 16 * k; }
    else y += p.para('证道　' + b.thisWeek.preacher, MX + 10, y, tw, { size: 10.5, weight: 500, align: 'center', color: C.text }).h;
    const teachTitles = teachOf(b);
    if (teachTitles.length) y += 12 * k + p.para('本周教歌　' + teachTitles.join('、'), MX + 10, y + 12 * k, tw, { size: 10.5, weight: 600, align: 'center', color: C.green }).h;
    const topBottom = y;
    // 封面经文：贴底排
    const verse = b.thisWeek.coverVerse, ref = b.thisWeek.coverVerseRef || b.thisWeek.scripture;
    let vh = 0, vlines = 0;
    const vw = CW - 30;
    if (!isEmpty(verse) || !isEmpty(ref)) {
      const dryP = new Pen(p.g, true, k);
      if (!isEmpty(verse)) { const r = dryP.para(verse, 0, 0, vw, { size: 10, lh: 1.5 }); vh += r.h; vlines = r.lines; }
      if (!isEmpty(ref)) vh += 15 * k;
      const vTop = LIMIT - 10 * k - vh;
      p.line(cx - 8 * PT, vTop - 12 * k, cx + 8 * PT, vTop - 12 * k, { color: C.line, w: 0.6 });
      let vy = vTop;
      if (!isEmpty(verse)) vy += p.para(verse, MX + 15, vy, vw, { size: 10, lh: 1.5, align: 'center', color: C.text }).h;
      if (!isEmpty(ref)) p.text((isEmpty(verse) ? '' : '— ') + ref, cx, vy + 12 * k, { size: 10, color: C.muted, align: 'center', spacing: 0.5 });
      if (topBottom > vTop - 18 * k) p.overlap = true;
    }
    footer(p, 1, b);
    return vlines;
  }

  // ── 第 2 页：本周聚会信息 ──
  function page2(p, b) {
    const w = b.thisWeek, k = p.k;
    let y = header(p, '本周聚会', `${dateZh(b.date)}　${b.weekday}`);
    y = section(p, '服侍同工', y);
    y = row(p, '证　道', w.preacher, y);
    y = row(p, '主　理', w.presider, y);
    y = row(p, '祷　告', w.prayer, y);
    y = row(p, '敬拜主领', w.worshipLeader, y);
    y += 6 * k;
    y = section(p, '敬拜诗歌', y, w.songs.length ? `共 ${w.songs.length} 首` : '');
    const songs = w.songs.length ? w.songs : [null, null, null, null];
    songs.forEach((s, i) => {
      p.text(String(i + 1), MX + 8 * k, y + 10.5 * k, { size: 10.5, weight: 600, color: C.green, align: 'right' });
      if (!s) { p.blank(MX + 18 * k, y + 10.5 * k, 160); y += 17 * k; return; }
      const tagW = s.teach ? 38 * k : 0;   // 右侧留给「教歌」标签
      const r = p.para(s.title, MX + 18 * k, y, CW - 18 * k - tagW, { size: 11.5, weight: s.teach ? 700 : 600, lh: 1.35 });
      if (s.teach) p.pill('教歌', PW - MX, y + 10.5 * k, { size: 8.5, align: 'right' });
      y += r.h + 6 * k;
    });
    y += 6 * k;
    y = section(p, '主日聚会时间', y);
    const teach = teachOf(b);
    timeTable(p, b.template.sundaySchedule, y, { note: it => (teach.length && /学唱/.test(it.item) ? '本周教歌：' + teach.join('、') : '') });
    footer(p, 2, b);
  }

  // ── 第 3 页：晚餐服侍（全部小组，下周轮到的一组标红）──
  function page3(p, b) {
    const k = p.k, d = b.dinner || { groups: [], nextIdx: -1 };
    let y = header(p, '晚餐服侍', '');
    if (!d.groups.length) {
      y = section(p, '轮值名单', y);
      p.text('没有读到晚餐服侍名单', MX, y + 11 * k, { size: 10.5, color: C.muted });
      p.blank(MX, y + 30 * k, 160);
      footer(p, 3, b);
      return;
    }
    const cur = d.groups[d.nextIdx];
    if (cur) y += p.para(`下周 ${dateShort(b.nextDate)} 轮到：${cur.name}`, MX, y - 2 * k, CW, { size: 12.5, weight: 700, color: C.red, lh: 1.35 }).h + 6 * k;
    y = section(p, '轮值名单', y, `共 ${d.groups.length} 组　每周轮一组`);
    d.groups.forEach((g, i) => {
      const hot = i === d.nextIdx, col = hot ? C.red : C.text;
      const label = /^第\s*\d+\s*组$/.test(g.name) ? g.name : `第${i + 1}组　${g.name}`;
      const members = g.members.length ? g.members.join('、') : '（未填写成员）';
      const mx = MX + 4 * k, mw = CW - 8 * k;
      const mh = new Pen(p.g, true, k).para(members, mx, 0, mw, { size: 10.5, weight: 500, lh: 1.4 }).h;
      const bh = 17 * k + mh + 7 * k;
      if (hot && !p.dry) { p.g.save(); p.g.fillStyle = C.redBg; roundRectPath(p.g, MX - 3 * k, y - 4 * k, CW + 6 * k, bh, 4 * k); p.g.fill(); p.g.restore(); }
      p.text(label, mx, y + 11.5 * k, { size: 11.5, weight: 700, color: col });
      if (hot) p.pill('下周', PW - MX - 4 * k, y + 11.5 * k, { size: 8.5, align: 'right', bg: C.red });
      p.para(members, mx, y + 15 * k, mw, { size: 10.5, weight: 500, lh: 1.4, color: col });
      p.mark(y - 4 * k + bh);
      y += bh + 5 * k;
    });
    footer(p, 3, b);
  }

  // ── 第 4 页：教会生活 ──
  function page4(p, b) {
    const n = b.nextWeek, k = p.k;
    let y = header(p, '教会生活', '');
    y = section(p, '周间聚会', y);
    b.template.weekly.forEach(d => {
      p.text(d.day, MX, y + 10 * k, { size: 10.5, weight: 700 });
      y = timeTable(p, d.items, y, { indent: 30 * k });
      y += 2 * k;
    });
    y += 4 * k;
    y = section(p, '下周服侍', y, `${dateZh(b.nextDate)}　${weekdayZh(b.nextDate)}`);
    y = row(p, '证　道', n.preacher, y, { size: 10.5 });
    if (!isEmpty(n.sermonTitle)) y = row(p, '　主题', n.sermonTitle, y, { size: 10, gap: 4 });
    if (!isEmpty(n.scripture)) y = row(p, '　经文', n.scripture, y, { size: 10, gap: 4 });
    y = row(p, '主　理', n.presider, y, { size: 10.5 });
    y = row(p, '祷　告', n.prayer, y, { size: 10.5 });
    y = row(p, '晚餐服侍', n.dinner, y, { size: 10.5 });
    y = row(p, '服侍小组', n.serviceGroup, y, { size: 10.5 });
    y = row(p, '小组人员', n.groupMembers, y, { size: 10.5 });
    if (b.notices.length) {
      y += 4 * k;
      y = section(p, '特别通知', y);
      b.notices.forEach(t => {
        p.text('•', MX + 2, y + 10 * k, { size: 10.5, color: C.green });
        y += p.para(t, MX + 12 * k, y, CW - 12 * k, { size: 10.5, weight: 500, lh: 1.4 }).h + 5 * k;
      });
    }
    footer(p, 4, b);
  }

  // ── 歌谱标记 / 涂改：笔迹用相对图片宽高的 0~1 坐标保存（和诗歌库看图模式同一格式），这里按同样的规则画出来 ──
  function markKey(src) {   // 和 app.js 的 mkKeyOf 完全一致：去掉 ? 后面的参数再取哈希
    const str = String(src || '').replace(/\?.*$/, ''); if (!str) return '';
    let h = 5381; for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }
  function drawMarkStroke(ctx, st, W, H) {
    ctx.save(); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (st.t === 'tx') {
      ctx.font = `700 ${Math.max(8, st.f * W)}px ${SANS}`; ctx.fillStyle = st.c; ctx.textBaseline = 'middle';
      ctx.fillText(st.s, st.x * W, st.y * H); ctx.restore(); return;
    }
    const q = st.p || [];
    if (q.length < 2) { ctx.restore(); return; }
    ctx.lineWidth = Math.max(1, st.w * W);
    if (st.t === 'er') { ctx.globalCompositeOperation = 'destination-out'; ctx.strokeStyle = ctx.fillStyle = '#000'; }
    else if (st.t === 'wo') { ctx.strokeStyle = ctx.fillStyle = '#fff'; }
    else if (st.t === 'hl') { ctx.globalAlpha = 0.38; ctx.strokeStyle = ctx.fillStyle = st.c; }
    else { ctx.strokeStyle = ctx.fillStyle = st.c; }
    if (q.length === 2) { ctx.beginPath(); ctx.arc(q[0] * W, q[1] * H, ctx.lineWidth / 2, 0, Math.PI * 2); ctx.fill(); }
    else {
      ctx.beginPath(); ctx.moveTo(q[0] * W, q[1] * H);
      for (let i = 2; i < q.length - 2; i += 2) ctx.quadraticCurveTo(q[i] * W, q[i + 1] * H, (q[i] + q[i + 2]) / 2 * W, (q[i + 1] + q[i + 3]) / 2 * H);
      ctx.lineTo(q[q.length - 2] * W, q[q.length - 1] * H); ctx.stroke();
    }
    ctx.restore();
  }
  // 把一首歌的标记画在已经画好的谱图上（单独一层，橡皮只擦标记、不擦谱图）
  function drawScoreMarks(g, s, x, y, w, h) {
    const strokes = s.marks && s.marks[markKey(s.src)];
    if (!Array.isArray(strokes) || !strokes.length || typeof document === 'undefined') return;
    const sc = g.getTransform ? g.getTransform().a : 2;
    const cw = Math.max(1, Math.min(4096, Math.round(w * sc))), ch = Math.max(1, Math.round(cw * h / w));
    const layer = document.createElement('canvas'); layer.width = cw; layer.height = ch;
    const lg = layer.getContext('2d');
    strokes.forEach(st => drawMarkStroke(lg, st, cw, ch));
    g.drawImage(layer, x, y, w, h);
    layer.width = layer.height = 0;
  }

  // ── 歌谱附页：一首歌一页（逻辑页 5、6、7…）──
  function scorePage(p, b, assets, idx) {
    const list = scoreItems(b), it = list[idx], g = p.g;
    const SM = 9 * PT, top = 9 * PT;
    if (!it) { footer(p, 5 + idx, b, ''); return; }
    const s = it.s, teach = !!s.teach;
    const f = levelOf(assets).score;   // 标题行随字号档位放大（谱图自己占满剩余空间）
    // 标题行：序号圆点 + 歌名（教歌的右侧加「教歌」标签）
    const rad = 9 * f, cy = top + rad;
    if (!p.dry) { g.save(); g.fillStyle = C.green; g.beginPath(); g.arc(SM + rad, cy, rad, 0, Math.PI * 2); g.fill(); g.restore(); }
    p.text(String(it.no), SM + rad, cy + 3.7 * f, { size: 10 * f, weight: 700, color: '#fff', align: 'center' });
    const tagW = teach ? 44 * f : 0, tx = SM + 2 * rad + 6 * f;
    const r = p.para(s.title, tx, cy - 8.8 * f, PW - SM - tx - tagW, { size: 13 * f, weight: 700, lh: 1.25 });
    if (teach) p.pill('教歌', PW - SM, cy + 4 * f, { size: 8.5 * f, align: 'right' });
    const ruleY = Math.max(top + 21 * f, cy - 8.8 * f + r.h) + 5;
    p.line(SM, ruleY, PW - SM, ruleY, { color: teach ? C.green : C.line, w: teach ? 1.2 : 0.6 });
    // 谱图：等比缩放放进剩余空间，水平居中
    const yImg = ruleY + 8, maxW = PW - 2 * SM, maxH = LIMIT - 2 - yImg;
    const img = assets && assets.scores && assets.scores[s.src];
    if (img) {
      const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
      const k = Math.min(maxW / iw, maxH / ih), w = iw * k, h = ih * k, x = (PW - w) / 2;
      if (!p.dry) { g.drawImage(img, x, yImg, w, h); drawScoreMarks(g, s, x, yImg, w, h); }
      p.line(x, yImg + h + 0.3, x + w, yImg + h + 0.3, { color: C.rule, w: 0.4 });
      p.mark(yImg + h);
    } else {
      const failed = assets && assets.scoreFail && assets.scoreFail[s.src];
      if (!p.dry) { g.save(); g.setLineDash([4, 3]); g.strokeStyle = C.rule; g.lineWidth = 0.8; g.strokeRect(SM, yImg, maxW, Math.min(maxH, 220)); g.restore(); }
      p.text(failed ? '这首歌的谱图没能载入' : '谱图加载中…', PW / 2, yImg + 100, { size: 10, color: C.faint, align: 'center' });
      p.mark(yImg + Math.min(maxH, 220));
    }
    footer(p, 5 + idx, b, `歌谱 ${idx + 1} / ${list.length}　·　${dateShort(b.date)}`);
  }

  const PAGES = { 1: page1, 2: page2, 3: page3, 4: page4 };
  const pageFn = n => (n <= 4 ? PAGES[n] : (p, b, a) => scorePage(p, b, a, n - 5));
  // 字号档位：k 是整页字号 / 间距的放大比例（1 = 原来的大小）。每页从 top 开始试，放不下就一步步缩小，取放得下的最大值。
  // warn：低于这个比例就提示「已自动缩小字号」（说明这一页内容多，字会比设定的小）
  const FONT_LEVELS = deepFreeze({
    std: { id: 'std', label: '标准', top: 1, warn: 1, score: 1 },
    large: { id: 'large', label: '大字（适合长辈）', top: 1.5, warn: 1.2, score: 1.2 },
  });
  const FONT_ORDER = ['large', 'std'];
  const DEFAULT_FONT = 'large';
  const levelOf = assets => FONT_LEVELS[assets && assets.fontLevel] || FONT_LEVELS[DEFAULT_FONT];
  const scalesOf = lv => { const a = []; for (let k = lv.top; k > 0.695; k -= 0.05) a.push(Math.round(k * 100) / 100); return a; };
  // 选出放得下的最大字号比例；最小比例仍放不下就返回 overflow=true（调用方必须提示，不能静默截断）
  function fitPage(g, n, b, assets) {
    if (n > 4) { const p = new Pen(g, true, 1); pageFn(n)(p, b, assets); return { k: 1, overflow: p.maxY > LIMIT + 0.5 }; }   // 歌谱附页：字号固定，谱图自适应
    const SCALES = scalesOf(levelOf(assets));
    for (const k of SCALES) {
      const p = new Pen(g, true, k);
      pageFn(n)(p, b, assets);
      if (p.maxY <= LIMIT + 0.5 && !p.overlap) return { k, overflow: false };
    }
    return { k: SCALES[SCALES.length - 1], overflow: true };
  }
  // 在 g 上画第 n 页（g 已按 px/pt 缩放，原点在该页左上角）
  function drawPage(g, n, b, assets, fit) {
    fit = fit || fitPage(g, n, b, assets);
    g.save();
    g.fillStyle = '#fff'; g.fillRect(0, 0, PW, PH);
    const p = new Pen(g, false, fit.k);
    pageFn(n)(p, b, assets);
    g.restore();
    return fit;
  }

  // ═════════════ 三种导出模式（拼版）═════════════
  const MODES = deepFreeze({
    flip: {
      id: 'flip', label: '背面反转打印版', short: '背面反转', paper: 'a4', orientation: 'landscape', isDefault: true,
      desc: 'A4 横向 2 页：第一面 [4 | 1]；第二面按 [2 | 3] 拼好后整面旋转 180°。真机已验证。',
      sheets: [{ left: 4, right: 1, rotate: 0 }, { left: 2, right: 3, rotate: 180 }],
    },
    duplex: {
      id: 'duplex', label: '标准双面打印版', short: '标准双面', paper: 'a4', orientation: 'landscape',
      desc: 'A4 横向 2 页：[4 | 1]、[2 | 3]，均为正常方向。',
      sheets: [{ left: 4, right: 1, rotate: 0 }, { left: 2, right: 3, rotate: 0 }],
    },
    mobile: {
      id: 'mobile', label: '手机阅读版', short: '手机阅读', paper: 'a5', orientation: 'portrait',
      desc: 'A5 四页正常阅读顺序，适合 WhatsApp 分享。',
      pages: [1, 2, 3, 4],
    },
  });
  const MODE_ORDER = ['flip', 'duplex', 'mobile'];
  // 每种模式输出的 PDF 页面（逻辑页号 + 旋转）
  // nScores = 附几页歌谱（0 = 不附）。打印版：每 4 首一张纸，正面 [1|3]、背面 [4|2]（背面的旋转和主体第二面相同），
  // 沿中线裁开后每半张正反面各一首；手机版：每首一页，接在第 4 页后面。page: 0 = 空白格。
  function layoutOf(modeId, nScores) {
    const m = MODES[modeId]; if (!m) throw new Error('未知模式 ' + modeId);
    const n = Math.max(0, nScores | 0);
    const out = m.sheets ? m.sheets.map(s => ({ w: 2 * PW, h: PH, slots: [{ page: s.left, x: 0 }, { page: s.right, x: PW }], rotate: s.rotate }))
      : m.pages.map(p => ({ w: PW, h: PH, slots: [{ page: p, x: 0 }], rotate: 0 }));
    if (!n) return out;
    if (m.sheets) {
      const backRot = m.sheets[m.sheets.length - 1].rotate;
      for (let i = 0; i < n; i += 4) {
        const pg = j => (i + j < n ? 5 + i + j : 0);
        out.push({ w: 2 * PW, h: PH, slots: [{ page: pg(0), x: 0 }, { page: pg(2), x: PW }], rotate: 0, scoreSheet: true });
        if (i + 1 < n) out.push({ w: 2 * PW, h: PH, slots: [{ page: pg(3), x: 0 }, { page: pg(1), x: PW }], rotate: backRot, scoreSheet: true });
      }
    } else for (let i = 0; i < n; i++) out.push({ w: PW, h: PH, slots: [{ page: 5 + i, x: 0 }], rotate: 0, scoreSheet: true });
    return out;
  }
  /* 合成一个 PDF 页面：pageCanvas[n] 是已画好的逻辑页画布（同一缩放）。
   * rotate=180 时旋转整个画面（文字、线条、页码、左右位置一起转），不是只交换左右。 */
  function composeSheet(makeCanvas, sheet, pageCanvas, scale) {
    const c = makeCanvas(Math.round(sheet.w * scale), Math.round(sheet.h * scale));
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.save();
    if (sheet.rotate === 180) { g.translate(c.width, c.height); g.rotate(Math.PI); }
    sheet.slots.forEach(s => { const pc = pageCanvas[s.page]; if (pc) g.drawImage(pc, Math.round(s.x * scale), 0, Math.round(PW * scale), c.height); });   // 没有画布 = 空白格
    g.restore();
    return c;
  }
  // 画单个逻辑页（PDF 导出时按需逐页画、用完即放，省手机内存）
  function renderLogicalPage(makeCanvas, b, assets, scale, n) {
    const c = makeCanvas(Math.round(PW * scale), Math.round(PH * scale));
    const g = c.getContext('2d'); g.scale(scale, scale);
    return { canvas: c, fit: drawPage(g, n, b, assets) };
  }
  function renderLogicalPages(makeCanvas, b, assets, scale, nScores) {
    const out = {}, fits = {};
    const pages = [1, 2, 3, 4]; for (let i = 0; i < (nScores | 0); i++) pages.push(5 + i);
    pages.forEach(n => { const r = renderLogicalPage(makeCanvas, b, assets, scale, n); out[n] = r.canvas; fits[n] = r.fit; });
    return { canvases: out, fits };
  }
  function fileName(b, modeId) {
    return `主日周报_${b.date}_${MODES[modeId].short}${b.test ? '_TEST' : ''}.pdf`;
  }

  return {
    TZ, SCHEMA, TEMPLATE, FIELDS, MODES, MODE_ORDER, FONT_LEVELS, FONT_ORDER, DEFAULT_FONT, BOOKS, PW, PH, PT, LIMIT,
    todayInTZ, parseKey, isDateKey, addDays, weekdayOf, sundayOnOrAfter, currentSunday, nextWeekKey, dateZh, dateShort, weekdayZh,
    clean, passageText, rolePersons, hostOf, prayerOf, dinnerOf, songsOf, extractAuto, buildBulletin, cloneSnapshot, validSnapshot, deepFreeze, getPath,
    wrap, Pen, fitPage, drawPage, layoutOf, composeSheet, renderLogicalPage, renderLogicalPages, fileName,
    scoreItems, teachOf, markKey, drawMarkStroke,
  };
});
