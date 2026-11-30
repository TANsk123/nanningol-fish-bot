// ==UserScript==
// @name         南宁Online · 自动钓鱼助手
// @namespace    https://github.com/TANsk123
// @version      1.0.0
// @description  南宁Online 江边钓鱼辅助：读取钓鱼界面相位，自动完成抛竿、扬竿、收线，带页内控制面板与收益统计
// @match        https://nanningol.com/*
// @match        https://www.nanningol.com/*
// @run-at       document-idle
// @grant        none
// @license      MIT
// @homepageURL  https://github.com/TANsk123/nanningol-fish-bot
// @supportURL   https://github.com/TANsk123/nanningol-fish-bot/issues
// @downloadURL  https://raw.githubusercontent.com/TANsk123/nanningol-fish-bot/main/nanningol-fish-bot.user.js
// @updateURL    https://raw.githubusercontent.com/TANsk123/nanningol-fish-bot/main/nanningol-fish-bot.user.js
// ==/UserScript==

/**
 * 原理（全部是读现有界面 + 派发按键，没有自己发请求）：
 *
 *   游戏把钓鱼状态写在 DOM 上：
 *     #fishing-ui .fish-live[data-phase]  —— ready / cast / wait / nibble / bite / fight / landed / lost
 *     [data-tension-label] 张力百分比    [data-direction] 鱼游向
 *   它的键盘监听在 window 上（capture），认 event.code，不校验 isTrusted：
 *     空格按下 = 蓄力 / 收线 / 扬竿，松开 = 抛竿 / 泄力
 *   所以这里做的是一个「读相位 → 到点按空格」的自动机，和真人按键走同一条路径。
 *
 *   注意：钓鱼是服务端结算的（v1/progression/fishing），脚本只能按得快、按得准，
 *   改不了结果 —— 连续猛点会被 429 限流，所以节奏都带随机抖动。
 */

(function () {
  'use strict';

  if (window.__nnFish) {
    window.__nnFish.show();
    return;
  }

  // ───────────────────────── 配置 ─────────────────────────

  const VERSION = '0.25.1';
  const CFG_KEY = 'nn-fish-bot-v1';
  const FULL_CHARGE_MS = 1500; // 游戏里蓄力 1.5s 封顶，而且封顶后不会回落 —— 多按只会更稳
  const DEFAULTS = {
    chargeMs: 1700,     // 比 1.5s 多按 200ms，保证一定是满力
    aimHotspot: true,   // 自动对准蓄力条上的鱼泡圈 / 黄金鱼窝（2.0 新增）
    autoDepth: true,    // 按鱼泡圈的深度提示自动调钓深
    strikeDelayMs: 130, // 黑漂后多久松开（扬竿）
    tensionLow: 0.5,    // 低于此值收线（仅「一直收线」关闭时生效）
    tensionHigh: 0.8,   // 高于此值泄力（仅「一直收线」关闭时生效）
    alwaysReel: false,  // 2.0 起默认用「张力绿区」模式：45%~82% 内收线才有加成
    steer: true,        // 自动控竿（A/D）
    restMin: 1100,      // 入护后歇多久再抛
    restMax: 1700,
    waitTimeoutS: 90,   // 等口多久没动静就重抛（静候最多等这么久）
    maxCasts: 0,        // 0 = 不限
    autoSell: true,     // 鱼护满了自动整护出售
    autoResume: false,  // 被保护逻辑停掉后自动续钓
    autoResumeSec: 30,  // 续钓前等多久
    autoCaptcha: false, // 公开版默认关闭：验证码自动识别需自建本地 OCR 服务，默认不走
    captchaTries: 3,    // 同一轮弹窗最多自动试几张图（失败会点「换一题」）
    ocrUrl: '',        // 公开版留空：要用验证码识别请自己部署 OCR 并填地址
    syncUrl: '',       // 公开版留空：战报同步需自建本地服务，默认关闭
    syncToken: 'nnfish',
    maxRps: 6,          // 每秒请求超过这个数就主动刹车（正常 4~5）
    panelSize: null,    // 面板尺寸 {w,h}，null = 326 宽、高度自适应内容
    fontScale: 1,       // 字号倍率 0.85 ~ 1.35（Ctrl+滚轮调）
    theme: 'dark',      // dark / light
    colorGroup: 'cool', // cool 冷色系 / warm 暖色系
    accent: '#2E6E6E',  // 当前强调色
    accentCool: '#2E6E6E',
    accentWarm: '#D4B896',
    panelPos: null,     // 面板位置 {x,y}，null = 默认左下
  };

  function loadCfg() {
    try {
      const raw = JSON.parse(localStorage.getItem(CFG_KEY) || 'null');
      return { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
    } catch {
      return { ...DEFAULTS };
    }
  }
  function saveCfg() {
    try {
      localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
    } catch {}
  }

  let cfg = loadCfg();
  // 老配置迁移 + 数值兜底：localStorage 里存过什么都有可能（旧版本、手改、写坏），
  // 统一 clamp 一遍。重点是别让 NaN 漏进去 —— 比如 chargeMs=NaN 会让
  // 「蓄力到点松手」永远不成立，脚本就卡在按住空格上不动了。
  function sanitizeCfg() {
    const num = (v, lo, hi, dflt) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
    };
    // 钓鱼 2.0 换了搏鱼机制（张力绿区 45%~82%），老配置一次性切到张力模式。
    // 原来「一直按住收线」在 2.0 里会把张力顶出绿区，甚至过 94% 断线。
    // 战报回到本地服务（无额度限制）
    if (!cfg.v4Migrated) {
      cfg.syncUrl = DEFAULTS.syncUrl;
      cfg.v4Migrated = true;
    }
    if (!cfg.v2Migrated) {
      cfg.alwaysReel = false;
      cfg.tensionLow = 0.5;
      cfg.tensionHigh = 0.8;
      cfg.v2Migrated = true;
    }
    // 蓄力：老版本存在 1050/1450 这种「不到满」的值，一次性抬到满力档；
    // 之后用户自己拖到多少就是多少（600~2400）
    if (!cfg.chargeMigrated) {
      if (!(Number(cfg.chargeMs) >= FULL_CHARGE_MS)) cfg.chargeMs = DEFAULTS.chargeMs;
      cfg.chargeMigrated = true;
    }
    cfg.chargeMs = num(cfg.chargeMs, 600, 2400, DEFAULTS.chargeMs);
    cfg.aimHotspot = cfg.aimHotspot !== false;
    cfg.autoDepth = cfg.autoDepth !== false;
    cfg.strikeDelayMs = num(cfg.strikeDelayMs, 60, 400, DEFAULTS.strikeDelayMs);
    cfg.waitTimeoutS = num(cfg.waitTimeoutS, 30, 600, DEFAULTS.waitTimeoutS);
    cfg.maxCasts = Math.round(num(cfg.maxCasts, 0, 9999, DEFAULTS.maxCasts));
    cfg.tensionLow = num(cfg.tensionLow, 0.1, 0.7, DEFAULTS.tensionLow);
    cfg.tensionHigh = num(cfg.tensionHigh, 0.55, 0.95, DEFAULTS.tensionHigh);
    cfg.maxRps = num(cfg.maxRps, 1, 20, DEFAULTS.maxRps);
    cfg.restMin = num(cfg.restMin, 0, 10000, DEFAULTS.restMin);
    cfg.restMax = num(cfg.restMax, cfg.restMin, 10000, DEFAULTS.restMax);
    cfg.autoResumeSec = num(cfg.autoResumeSec, 5, 600, DEFAULTS.autoResumeSec);
    cfg.captchaTries = Math.round(num(cfg.captchaTries, 1, 5, DEFAULTS.captchaTries));
    cfg.fontScale = num(cfg.fontScale, 0.85, 1.35, 1);
    if (typeof cfg.ocrUrl !== 'string' || !/^https?:\/\//.test(cfg.ocrUrl)) cfg.ocrUrl = DEFAULTS.ocrUrl;
    // 留空 = 关闭同步；写错了就当没配
    cfg.syncUrl = typeof cfg.syncUrl === 'string' && cfg.syncUrl
      ? (/^https?:\/\//.test(cfg.syncUrl) ? cfg.syncUrl : '')
      : (cfg.syncUrl === '' ? '' : DEFAULTS.syncUrl);
    saveCfg();
  }
  sanitizeCfg();

  // ───────────────────── 收益前 10（本地历史，跨刷新保留） ─────────────────────

  const TOP_KEY = 'nn-fish-top-v1';
  const TOP_N = 10;
  const esc = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function loadTop() {
    try {
      const a = JSON.parse(localStorage.getItem(TOP_KEY) || '[]');
      if (!Array.isArray(a)) return [];
      return a
        .filter((x) => x && Number.isFinite(x.value) && Number.isFinite(x.kg))
        .slice(0, TOP_N);
    } catch {
      return [];
    }
  }

  let topFish = loadTop();

  function recordTop(f) {
    if (!f || !Number.isFinite(f.kg)) return;
    topFish.push({
      name: f.name || '鱼',
      kg: Math.round(f.kg * 100) / 100,
      value: Number.isFinite(f.value) ? f.value : 0,
      grade: f.grade || 0,
      at: Date.now(),
    });
    topFish.sort((a, b) => b.value - a.value || b.kg - a.kg);
    topFish = topFish.slice(0, TOP_N);
    try {
      localStorage.setItem(TOP_KEY, JSON.stringify(topFish));
    } catch {}
    renderTop();
  }

  function renderTop() {
    if (!refs || !refs.top) return;
    if (!topFish.length) {
      refs.top.innerHTML = '<div class="nnf-sub" style="font-size:.78em">还没上鱼</div>';
      return;
    }
    refs.top.innerHTML = topFish
      .map(
        (f, i) =>
          `<div class="nnf-toprow${i === 0 ? ' first' : ''}">` +
          `<span class="rk">${i + 1}</span>` +
          `<span class="nm">${esc(f.name)}</span>` +
          `<span class="kg">${f.kg.toFixed(2)}kg</span>` +
          `<span class="val">${f.value}🪙</span>` +
          `</div>`,
      )
      .join('');
  }

  // ── 最近上鱼（时间顺序，最新在前，最多 10 条） ──

  const RECENT_KEY = 'nn-fish-recent-v1';
  const RECENT_N = 10;

  function loadRecent() {
    try {
      const a = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      if (!Array.isArray(a)) return [];
      return a.filter((x) => x && Number.isFinite(x.kg)).slice(0, RECENT_N);
    } catch {
      return [];
    }
  }

  let recentFish = loadRecent();

  function recordRecent(f) {
    if (!f || !Number.isFinite(f.kg)) return;
    recentFish.unshift({
      name: f.name || '鱼',
      kg: Math.round(f.kg * 100) / 100,
      value: Number.isFinite(f.value) ? f.value : 0,
      grade: f.grade || 0,
      at: Date.now(),
    });
    recentFish = recentFish.slice(0, RECENT_N);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(recentFish));
    } catch {}
    renderRecent();
  }

  // 统一按北京时间（UTC+8）显示，精确到秒；当天只显示 时:分:秒，跨天带月-日
  const BJ_FMT = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  function bjParts(ts) {
    const out = { mo: '', d: '', h: '00', mi: '00', s: '00' };
    for (const p of BJ_FMT.formatToParts(new Date(ts || Date.now()))) {
      if (p.type === 'month') out.mo = p.value;
      else if (p.type === 'day') out.d = p.value;
      else if (p.type === 'hour') out.h = p.value.padStart(2, '0');
      else if (p.type === 'minute') out.mi = p.value;
      else if (p.type === 'second') out.s = p.value;
    }
    return out;
  }

  function fmtTime(ts) {
    const a = bjParts(ts);
    const now = bjParts(Date.now());
    const sameDay = a.mo === now.mo && a.d === now.d;
    return (sameDay ? '' : a.mo + '-' + a.d + ' ') + a.h + ':' + a.mi + ':' + a.s;
  }

  function renderRecent() {
    if (!refs || !refs.recent) return;
    if (!recentFish.length) {
      refs.recent.innerHTML = '<div class="nnf-empty">还没上过鱼</div>';
      return;
    }
    refs.recent.innerHTML = recentFish
      .map(
        (f, i) =>
          '<div class="nnf-toprow recent' + (i === 0 ? ' first' : '') + '">' +
          '<span class="tm">' + fmtTime(f.at) + '</span>' +
          '<span class="nm">' + esc(f.name) + '</span>' +
          '<span class="kg">' + f.kg.toFixed(2) + 'kg</span>' +
          '<span class="val">' + f.value + '🪙</span>' +
          '</div>',
      )
      .join('');
  }

  // ── 按鱼种汇总（数量 / 总额 / 均价），跨刷新保留 ──

  const SPECIES_KEY = 'nn-fish-species-v1';

  function loadSpecies() {
    try {
      const o = JSON.parse(localStorage.getItem(SPECIES_KEY) || '{}');
      return o && typeof o === 'object' ? o : {};
    } catch {
      return {};
    }
  }

  let species = loadSpecies();

  function recordSpecies(f) {
    if (!f || !Number.isFinite(f.kg)) return;
    const name = (f.name || '未知').trim() || '未知';
    const e = species[name] || { count: 0, total: 0 };
    e.count += 1;
    e.total += Number.isFinite(f.value) ? f.value : 0;
    species[name] = e;
    try {
      localStorage.setItem(SPECIES_KEY, JSON.stringify(species));
    } catch {}
    renderSpecies();
  }

  function renderSpecies() {
    if (!refs || !refs.species) return;
    const rows = Object.entries(species)
      .map(([name, v]) => ({ name, count: v.count, total: v.total, avg: v.count ? v.total / v.count : 0 }))
      .sort((a, b) => b.total - a.total || b.count - a.count);
    if (!rows.length) {
      refs.species.innerHTML = '<div class="nnf-empty">还没上过鱼</div>';
      return;
    }
    const num = (n) => Number(n).toLocaleString('zh-CN');
    refs.species.innerHTML =
      '<div class="nnf-thead"><span>鱼种</span><span class="c">数量</span><span class="c">总额 ¥</span><span class="c">均价 ¥</span></div>' +
      rows
        .map(
          (r) =>
            '<div class="nnf-trow">' +
            '<span class="nm">' + esc(r.name) + '</span>' +
            '<span class="c">' + num(r.count) + '</span>' +
            '<span class="c tot">' + num(r.total) + '</span>' +
            '<span class="c">' + r.avg.toFixed(1) + '</span>' +
            '</div>',
        )
        .join('');
  }

  // ─────────────── 手机战报同步（推给本地 fish-stats 服务） ───────────────
  // 上鱼后把「这一场的计数 + 收益榜 + 最近上鱼」推给 syncUrl（需自建本地服务，默认关闭），
  // 手机连同一个 Wi-Fi 打开那个服务就能看。推不上去也不影响钓鱼。

  const SESSION_ID = Math.random().toString(36).slice(2, 8) + Date.now().toString(36);
  let syncTimer = null;
  let syncing = false;
  let lastSyncAt = 0;
  const SYNC_MIN_MS = 2 * 60 * 1000; // Cloudflare KV 免费版每天只有 1000 次写入，别每钓一条就写
  const syncState = { at: 0, ok: null };

  /** 把两个榜合并成一份去重后的上鱼记录（服务端还会再按 key 去重） */
  function collectCatches() {
    const seen = new Set();
    const out = [];
    for (const f of [...recentFish, ...topFish]) {
      if (!f || !Number.isFinite(f.kg)) continue;
      const key = `${f.at}|${f.name}|${f.kg}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ at: f.at, name: f.name, kg: f.kg, value: f.value, grade: f.grade });
    }
    return out;
  }

  function queueSync(delay = 1500) {
    if (!cfg.syncUrl) return;
    // 本地服务没有额度限制，钓到就推
    const wait = delay;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(doSync, wait);
  }

  async function doSync() {
    if (!cfg.syncUrl || syncing) return;
    syncing = true;
    try {
      const body = JSON.stringify({
        token: cfg.syncToken || '',
        session: { id: SESSION_ID, casts: st.casts, landed: st.landed, lost: st.lost, gold: st.gold },
        catches: collectCatches(),
        // 面板里「按鱼种汇总」的累计数据，手机端直接用这个，才算得准
        species,
      });
      const r = await fetch(cfg.syncUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body,
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      syncState.at = Date.now();
      syncState.ok = true;
      lastSyncAt = Date.now();
    } catch (e) {
      syncState.at = Date.now();
      syncState.ok = false;
    } finally {
      syncing = false;
      renderStatus();
    }
  }

  // ───────────────────────── 状态 ─────────────────────────

  const st = {
    running: false,
    userStopped: false, // 用户点了停止（卖鱼期间也要记住，别卖完自己恢复）
    stopReason: '',     // 上一次为什么停
    captcha: false,     // 是否卡在人机验证
    stoppedAt: 0,
    phase: '-',
    prevPhase: '-',
    phaseSince: 0,
    tension: NaN,
    dir: 0,
    inSpot: false,
    held: false,       // 空格当前是否按下
    charging: false,   // 是否处于「蓄力等松手抛竿」状态（和收线共用空格，必须分开）
    holdStart: 0,
    holdMs: 0,
    strikeAt: 0,
    steerKey: 0,
    lastToggleAt: 0,
    lastCastAt: 0,
    castDoneAt: 0,
    awaitCast: 0,
    castStreak: 0,     // 连续几次抛竿相位都没动 → 说明按键没生效
    offSpotAt: 0,
    lastSellAt: 0,
    coolUntil: 0,
    errStreak: 0,
    brakeUntil: 0,
    dirSeen: 0,
    dirAt: 0,
    steerAt: 0,
    startedAt: 0,
    casts: 0,
    landed: 0,
    lost: 0,
    gold: 0,
    best: 0,
    title: '',         // 游戏自己写的相位标题（准备抛竿 / 静候鱼讯 / 控竿搏鱼 …）
    stamina: NaN,
    lastFish: null,
    lastT: NaN,        // 上一次采样的张力，用来算斜率
    lastTat: 0,
    log: [],
  };

  const rand = (a, b) => a + Math.random() * (b - a);
  const now = () => performance.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const PHASE_CN = {
    ready: '待抛竿',
    cast: '抛竿中',
    wait: '等口',
    nibble: '试口',
    bite: '黑漂',
    fight: '搏鱼',
    landed: '已入护',
    lost: '跑鱼',
    offspot: '不在钓点',
  };

  /** 如果装了位置工具（nanningol-teleport），顺手把这一竿记进它的钓鱼记录面板 */
  function fishMark(kind, name) {
    try {
      window.tp?.fish?.mark?.(kind, name || '');
    } catch {}
  }

  function note(msg) {
    // 统一用北京时间，和收益榜里 fmtTime 的时区保持一致
    const p = bjParts(Date.now());
    st.log.unshift(`${p.h}:${p.mi}:${p.s} ${msg}`);
    if (st.log.length > 40) st.log.length = 40;
    renderLog();
  }

  // ───────────────────────── 读界面 ─────────────────────────

  /**
   * 从「鱼在左侧 · 反向控杆 D」这类文案里取出鱼在哪一边。
   * 只认“鱼在左/鱼在右/鱼向左/鱼向右”，不认“向右控竿”（那是相反的动作提示）。
   */
  function dirOf(txt) {
    if (!txt) return 0;
    const m = /鱼在(左|右)(?:侧|边)?|鱼向(左|右)游/.exec(txt);
    if (!m) return 0;
    return (m[1] || m[2]) === '右' ? 1 : -1;
  }

  /** 游戏 0.8.46 加的「在场确认」：五位数字图片验证 */
  function captchaOpen() {
    const d = document.querySelector('dialog.fish-check');
    if (d && d.open) return true;
    // 兜底：万一以后 class 改名，只要还挂着那个输入框就认得出
    const ans = document.querySelector('dialog[open] #fish-check-answer');
    return !!ans;
  }

  // 弹验证时把标签页标题也改了，切到别的窗口也能在任务栏看到
  let titleOrig = '';
  function captchaAlert(on) {
    try {
      if (on) {
        if (!titleOrig) titleOrig = document.title;
        if (!document.title.includes('需要验证')) document.title = '⚠ 需要验证 · ' + titleOrig;
      } else if (titleOrig) {
        document.title = titleOrig;
        titleOrig = '';
      }
    } catch {}
  }

  // ───────────────── 验证码自动识别（本地 OCR） ─────────────────
  // 「在场确认」那张五位数字图，当图来读：
  //   弹窗里的 <img> → 画到 canvas 取像素 → POST 给本地 ocr-server.ps1
  //   （需自行部署本地 OCR 服务，并在设置里填 ocrUrl；默认关闭）
  // 认出来才填，认不准就留着让人手输，绝不瞎填。
  const OCR_URL = ''; // 公开版不内置本地服务地址；需要时在设置里填 ocrUrl
  const CAPTCHA = { settleMs: 120, verifyMs: 2200 };
  let captchaBusy = false;
  let captchaSolvedFp = ''; // 这张图已经处理过（填过或认不准），别再重复请求
  let captchaResume = false; // 这次是「钓鱼中途被弹出来」的，过了接着钓
  let captchaTries = 0; // 同一轮弹窗里已经处理过几张图
  let captchaGaveUp = false; // 这轮放弃了，等弹窗关掉再重置
  const captchaStats = { solved: 0, failed: 0, reload: 0 };

  function captchaFp(img) {
    const s = img.currentSrc || img.src || '';
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    return h.toString(36) + ':' + s.length;
  }

  function captchaDataUrl(img) {
    const src = img.currentSrc || img.src || '';
    if (!src) return Promise.reject(new Error('图片没有 src'));
    if (src.indexOf('data:') === 0) return Promise.resolve(src);
    // 同源图片直接画 canvas；跨域被污染再退回按 URL 取原图
    try {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      return Promise.resolve(c.toDataURL('image/png'));
    } catch {}
    return fetch(src, { credentials: 'include' })
      .then((r) => {
        if (!r.ok) throw new Error('取图失败 ' + r.status);
        return r.blob();
      })
      .then(
        (blob) =>
          new Promise((res, rej) => {
            const fr = new FileReader();
            fr.onload = () => res(fr.result);
            fr.onerror = () => rej(fr.error || new Error('读图失败'));
            fr.readAsDataURL(blob);
          }),
      );
  }

  function captchaOcr(dataUrl) {
    return new Promise((resolve, reject) => {
      const url = cfg.ocrUrl || OCR_URL;
      if (!url) { reject(new Error('未配置 OCR 服务地址（公开版默认关闭）')); return; }
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url, true);
      xhr.timeout = 10000;
      xhr.setRequestHeader('Content-Type', 'text/plain');
      xhr.onload = () => {
        try {
          resolve(JSON.parse(xhr.responseText));
        } catch {
          reject(new Error('OCR 服务返回的不是 JSON'));
        }
      };
      xhr.onerror = () => reject(new Error('连不上本地 OCR 服务：fish-ocr\\start-ocr-server.bat 开了吗'));
      xhr.ontimeout = () => reject(new Error('OCR 超时'));
      xhr.send(dataUrl);
    });
  }

  function captchaWaitImg(img) {
    if (img.complete && img.naturalWidth > 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('验证码图片没加载出来')), 5000);
      img.addEventListener('load', () => { clearTimeout(t); resolve(); }, { once: true });
      img.addEventListener('error', () => { clearTimeout(t); reject(new Error('验证码图片加载失败')); }, { once: true });
    });
  }

  function captchaFill(dlg, digits) {
    const input = dlg.querySelector('#fish-check-answer') || dlg.querySelector('input');
    if (!input) return false;
    // 走原生 setter，Vue 的 v-model 才收得到
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (setter && setter.set) setter.set.call(input, digits);
    else input.value = digits;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  function captchaSubmit(dlg) {
    // 优先点「确认 / 提交 / 继续」这类按钮，别乱点弹窗里其它按钮
    const buttons = [...dlg.querySelectorAll('button')].filter(
      (b) => !b.hasAttribute('data-reload') && !b.hasAttribute('data-close') && !b.disabled,
    );
    const named = buttons.find((b) => /确认|确定|提交|继续|验证/.test(b.textContent || ''));
    const btn = named || (buttons.length === 1 ? buttons[0] : null);
    if (btn) { btn.click(); return; }
    const input = dlg.querySelector('#fish-check-answer') || dlg.querySelector('input');
    if (!input) return;
    input.focus();
    const o = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    for (const type of ['keydown', 'keypress', 'keyup']) input.dispatchEvent(new KeyboardEvent(type, o));
  }

  /** OCR 服务可能刚启动，失败再给一次机会 */
  function captchaOcrWithRetry(dataUrl) {
    return captchaOcr(dataUrl).catch(
      () => sleep(400).then(() => captchaOcr(dataUrl)),
    );
  }

  /** 等弹窗关掉；关掉 = 这题过了 */
  function captchaWaitClosed(dlg, ms) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        if (!captchaOpen() || !dlg.isConnected) { clearInterval(iv); resolve(true); }
        else if (Date.now() - t0 >= ms) { clearInterval(iv); resolve(false); }
      }, 120);
    });
  }

  /** 点「换一题」，换一张图再来 */
  function captchaReload(dlg) {
    const btn = dlg.querySelector('[data-reload]');
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  }

  function captchaResumeAfter() {
    if (!captchaResume) return;
    captchaResume = false;
    setTimeout(() => {
      if (captchaOpen()) return;
      if (!st.running) { note('验证通过，继续钓'); start(); }
    }, 400);
  }

  async function solveCaptcha() {
    if (cfg.autoCaptcha === false) return;
    if (!cfg.ocrUrl && !OCR_URL) return; // 公开版：没配 OCR 服务就完全不尝试，也不发任何请求
    if (captchaBusy || captchaGaveUp) return;
    const dlg = document.querySelector('dialog.fish-check');
    if (!dlg || !dlg.open) return;
    const img = dlg.querySelector('img');
    if (!img) return;
    const fp = captchaFp(img);
    if (fp === captchaSolvedFp) return;
    if (captchaTries >= (cfg.captchaTries || 3)) return;

    captchaBusy = true;
    try {
      await captchaWaitImg(img);
      const dataUrl = await captchaDataUrl(img);
      const res = await captchaOcrWithRetry(dataUrl);
      const digits = String((res && res.digits) || '');
      // 不管认没认出，这张图都算处理过了：tick 每 55ms 调一次，不标记会一直重发请求
      captchaSolvedFp = fp;
      if (!res || res.ok !== true || !/^\d{5}$/.test(digits)) {
        captchaGaveUp = true;
        note('验证码没认准（' + (digits || (res && res.error) || '无返回') + '），请手动输入');
        return;
      }
      if (!captchaFill(dlg, digits)) return;
      captchaTries++;
      note(`验证码 ${digits}（${res.ms || '?'}ms${res.votes ? ' · ' + res.votes + ' 票一致' : ''}）`);

      await sleep(CAPTCHA.settleMs);
      captchaSubmit(dlg);

      if (await captchaWaitClosed(dlg, CAPTCHA.verifyMs)) {
        captchaStats.solved++;
        note('验证通过');
        captchaResumeAfter();
        return;
      }

      // 窗口没关 = 答案不对（或提交没生效）
      captchaStats.failed++;
      const hint = (dlg.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 50);
      note('验证码没通过' + (hint ? '：' + hint : ''));
      if (captchaTries < (cfg.captchaTries || 3) && captchaReload(dlg)) {
        captchaStats.reload++;
        note('自动换一题，重试');
        // 新图的 src 变了 → 指纹变了 → 下一个 tick 会重新识别
      } else {
        captchaGaveUp = true;
        note('连续没通过，改成手动输入');
      }
    } catch (e) {
      captchaGaveUp = true;
      note('验证码识别出错：' + (e && e.message ? e.message : e));
    } finally {
      captchaBusy = false;
    }
  }

  /** 读蓄力条当前百分比（0~100），读不到返回 -1 */
  function readChargePct() {
    const el = document.querySelector('#fishing-ui [data-charge]');
    if (!el) return -1;
    const w = parseFloat(el.style.width || '');
    if (Number.isFinite(w)) return w;
    const aria = el.parentElement && el.parentElement.getAttribute('aria-valuenow');
    const n = parseFloat(aria || '');
    return Number.isFinite(n) ? n : -1;
  }

  /** 读鱼泡圈在蓄力条上的区间（百分比）；这条河没有鱼泡圈就返回 null */
  function readHotspotZone() {
    const z = document.querySelector('#fishing-ui [data-hotspot-zone]');
    if (!z || z.hasAttribute('hidden')) return null;
    const left = parseFloat(z.style.left || '');
    const width = parseFloat(z.style.width || '');
    if (!Number.isFinite(left) || !Number.isFinite(width) || width <= 0) return null;
    return { left, width, gold: z.classList.contains('is-gold') };
  }

  /** 按鱼泡圈的深度提示算目标钓深（米）；读不到返回 null */
  function depthTarget() {
    const root = document.getElementById('fishing-ui');
    if (!root) return null;
    const input = root.querySelector('input[name="depth"]');
    if (!input) return null;
    const max = Number(input.max);
    if (!Number.isFinite(max) || max <= 0.4) return null;
    const badge = root.querySelector('.fish-badge');
    const txt = badge ? badge.textContent || '' : '';
    let ratio = 0.5; // 没提示就按中层
    if (txt.includes('偏浅层')) ratio = 0.3;
    else if (txt.includes('偏近底')) ratio = 0.85;
    else if (txt.includes('偏中层')) ratio = 0.5;
    const v = Math.max(0.3, Math.min(max, max * ratio));
    return Math.round(v * 10) / 10;
  }

  /** 把钓深滑杆设到 v（米）；已经是这个值就直接返回 */
  function setDepth(v) {
    const input = document.querySelector('#fishing-ui input[name="depth"]');
    if (!input) return false;
    if (Math.abs(Number(input.value) - v) < 0.05) return true;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (setter && setter.set) setter.set.call(input, String(v));
    else input.value = String(v);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  function readFishing() {
    const root = document.getElementById('fishing-ui');
    if (!root || root.hidden) return { inSpot: false };
    const live = root.querySelector('.fish-live');
    const phase = (live && live.dataset.phase) || root.dataset.phase || 'ready';
    const tEl = root.querySelector('[data-tension-label]');
    const dEl = root.querySelector('[data-direction]');
    const dText = dEl ? dEl.textContent || '' : '';
    const msgEl = root.querySelector('[data-phase-message]');
    const titleEl = root.querySelector('.fish-phase strong');
    const sEl = root.querySelector('[data-stamina-label]');

    // 捕获卡：
    // <div class="fish-landed" data-grade>
    //   <h2>鲩鱼 <em>2.36 kg</em></h2><p>估价 34 🪙 · 已入鱼护</p>
    let fish = null;
    const card = root.querySelector('.fish-landed');
    if (card && !card.hidden) {
      const h2 = card.querySelector('h2');
      const kgEl = card.querySelector('h2 em');
      const txt = [...card.querySelectorAll('p')].map((x) => x.textContent || '').join(' ');
      // 2.0 的捕获卡改成「鱼护 N 闷 · 到店 M 闷」，不再是「估价 N」
      const val = /(?:鱼护|护河补贴|这尾可卖)\s*([\d,]+)/.exec(txt) || /估价\s*([\d,]+)/.exec(txt);
      const kgTxt = kgEl ? kgEl.textContent || '' : '';
      fish = {
        name: h2 ? (h2.textContent || '').replace(kgTxt, '').trim() : '',
        kg: kgEl ? parseFloat(kgTxt) : NaN,
        value: val ? Number(val[1].replace(/,/g, '')) : NaN,
        grade: Number(card.dataset.grade) || 0,
      };
    }

    // 兜底：卡片结构万一变了（比如换了 class / 换到右侧浮层），
    // 就在 landed 那一瞬间把整块界面的文字捞一遍，找「x.xx kg」和「估价 N」
    if (!fish && phase === 'landed') {
      const all = root.textContent || '';
      const kg = /([\d.]+)\s*kg/.exec(all);
      const val = /(?:鱼护|护河补贴|这尾可卖)\s*([\d,]+)/.exec(all) || /估价\s*([\d,]+)/.exec(all);
      if (kg || val) {
        fish = {
          name: '',
          kg: kg ? parseFloat(kg[1]) : NaN,
          value: val ? Number(val[1].replace(/,/g, '')) : NaN,
          grade: 0,
        };
      }
    }

    return {
      inSpot: true,
      phase,
      title: titleEl ? (titleEl.textContent || '').trim() : '',
      tension: tEl ? parseFloat(tEl.textContent) / 100 : NaN,
      stamina: sEl ? parseFloat(sEl.textContent) / 100 : NaN,
      // 鱼在哪边。注意别去匹配「向右控竿」—— 那是动作提示，方向和鱼正好相反。
      // 两种文案都要认：「鱼向右游 · 向左控竿 A」「鱼在左侧 · 反向控杆 D」
      dir: dirOf(dText) || (dEl ? 0 : dirOf(root.textContent || '')),
      load: (live && live.dataset.load) || '',
      msg: msgEl ? msgEl.textContent || '' : '',
      status: (root.querySelector('.fish-status') || {}).textContent || '',
      fish,
    };
  }

  // ───────────────────────── 按键派发 ─────────────────────────

  const KEYS = {
    Space: { code: 'Space', key: ' ' },
    KeyA: { code: 'KeyA', key: 'a' },
    KeyD: { code: 'KeyD', key: 'd' },
    KeyY: { code: 'KeyY', key: 'y' },
  };

  /**
   * 派发键盘事件。
   * 关键：必须打在 document.body 这类 Element 上 —— 游戏的监听器里有
   * 
.target?.closest('input,select,textarea')`，如果 target 是 window，
   * 这一步会抛 TypeError，整个 handler 直接中断，蓄力/收杆永远不会执行。
   */
  function fire(name, type) {
    const k = KEYS[name];
    if (!k) return;
    const target = document.body || document.documentElement;
    if (!target) return;
    const ev = new KeyboardEvent(type, {
      code: k.code,
      key: k.key,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    try {
      target.dispatchEvent(ev);
    } catch (e) {
      console.warn('[fish] 派发按键失败', e);
    }
  }

  // ───────────────────── 网络计数（查 429 用，纯只读） ─────────────────────

  /**
   * 给 fetch 包一层计数，只看游戏自己发往 v1/progression/fishing 的请求数。
   * 正常一场搏鱼游戏自己约 4~5 次/秒；如果面板上显示 9/秒以上就是有两份客户端在同时钓
   * （比如装了脚本又在控制台粘了一份、或者两个标签页开着同一个号）。
   * 只是数一数，不改请求、不改响应。
   */
  const net = { n: 0, rps: 0, total: 0, e429: 0 };

  function instrumentFetch() {
    if (window.__nnFishFetch || typeof window.fetch !== 'function') return;
    window.__nnFishFetch = true;
    const orig = window.fetch;
    window.fetch = function (...args) {
      let url = '';
      try {
        url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
      } catch {}
      // 游戏用的是相对路径 "v1/progression/fishing"，别按带斜杠的写法匹配
      if (url && url.includes('v1/progression/fishing')) {
        net.n++;
        net.total++;
        const p = orig.apply(this, args);
        try {
          p.then((r) => {
            if (r && r.status === 429) {
              net.e429++;
              onServer429();
            }
          }).catch(() => {});
        } catch {}
        return p;
      }
      return orig.apply(this, args);
    };
  }

  /**
   * 真收到 429 了：立刻停手，别再按 —— 越按越封。
   * 每来一次就翻倍延长冷却（3s → 6s → 12s → 24s → 30s 封顶），
   * 连续 5 次就干脆停下，等人来处理。
   */
  function onServer429() {
    if (!st.running || selling) return;
    const t = now();
    st.errStreak++;
    const wait = Math.min(30000, 3000 * Math.pow(2, Math.min(st.errStreak, 5) - 1));
    st.coolUntil = Math.max(st.coolUntil || 0, t + wait);
    // 429 会成串来，提示别刷屏：3 秒内只记一条
    if (!st.last429At || Date.now() - st.last429At > 3000) {
      st.last429At = Date.now();
      note(`429 请求过多，停手 ${Math.round(wait / 1000)} 秒（连续第 ${st.errStreak} 次）`);
    }
    if (st.errStreak >= 5 && st.running) {
      note('连续 429，先停下来 —— 可能是账号或这个网络的 IP 被限速（校园网/共享 IP 也会），刷新等 3~5 分钟再启动');
      pause('429 限流');
    }
  }

  /** 游戏在焦点落进 input/select/textarea 时会忽略空格，所以按之前先把焦点摘掉 */
  function blurPanel() {
    const a = document.activeElement;
    if (a && panel && panel.contains(a) && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName)) a.blur();
  }

  function holdOn() {
    if (st.held) return false;
    blurPanel();
    fire('Space', 'keydown');
    st.held = true;
    return true;
  }
  function holdOff() {
    if (!st.held) return false;
    fire('Space', 'keyup');
    st.held = false;
    return true;
  }

  /**
   * 窗口失焦时，游戏自己会把 reel / charge / steer 全部清零
   * （bundle 里就有 window.addEventListener("blur", ...) 这段），
   * 脚本这边如果还记着「按着」，就再也不会按第二次 —— 收线停在那里不动。
   * 所以失焦时必须把本地状态也归零，下一帧自然会重新按住。
   */
  function onWindowBlur() {
    const wasHolding = st.held;
    st.charging = false;
    st.strikeAt = 0;
    st.steerKey = 0;
    if (wasHolding) {
      fire('Space', 'keyup'); // 补一个松开，反正游戏已经清了，无害
      st.held = false;
      if (st.running && st.phase === 'fight') note('窗口失焦，正在重新按住收线');
    }
  }
  function steerTo(dir) {
    const key = dir > 0 ? 'KeyA' : dir < 0 ? 'KeyD' : 0; // 游戏提示：鱼向右游 → 向左控竿 A
    if (key === st.steerKey) return;
    if (st.steerKey) fire(st.steerKey, 'keyup');
    if (key) fire(key, 'keydown');
    st.steerKey = key;
  }

  // ───────────────────────── 主循环 ─────────────────────────

  function tick() {
    // 人机验证优先：弹出来就立刻停手，别继续空按
    if (captchaOpen()) {
      captchaAlert(true);
      if (st.running) {
        captchaResume = true;
        pause('需要人工验证');
        note(
          cfg.autoCaptcha === false
            ? '弹出「继续垂钓」验证码，已停手，请手动输入'
            : '弹出「继续垂钓」验证码，已停手，正在自动识别…',
        );
      }
      st.captcha = true;
      renderStatus();
      solveCaptcha(); // 内部有去重和节流，可以每帧调
      return;
    }
    if (st.captcha) {
      // 验证框关掉了：这一轮结束，把去重/次数清干净
      st.captcha = false;
      captchaSolvedFp = '';
      captchaTries = 0;
      captchaGaveUp = false;
    }
    captchaAlert(false);

    const s = readFishing();
    const t = now();
    st.inSpot = s.inSpot;
    // 不在钓点时 readFishing 不返回这些字段，别把 undefined 当数字显示成 NaN%
    st.tension = typeof s.tension === 'number' ? s.tension : NaN;
    st.stamina = typeof s.stamina === 'number' ? s.stamina : NaN;
    st.dir = s.dir || 0;
    st.title = s.title || '';

    if (!s.inSpot) {
      // 收竿动画 / 切镜头时 UI 会闪一下，短闪只挂起，真走开了才停
      if (st.running) {
        if (!st.offSpotAt) st.offSpotAt = t;
        st.phase = 'offspot';
        if (t - st.offSpotAt > 8000) {
          note('离开钓点超过 8 秒，自动暂停');
          pause('离开钓点');
        }
      } else {
        st.phase = 'offspot';
      }
      renderStatus();
      return;
    }
    st.offSpotAt = 0;

    // 相位变化
    if (s.phase !== st.prevPhase) {
      const from = st.prevPhase;
      st.prevPhase = s.phase;
      st.phaseSince = t;
      st.errStreak = 0; // 相位动了 = 这一竿确实推进了，错误计数清零
      if (s.phase !== 'ready') st.castStreak = 0;
      if (s.phase === 'cast' && from !== 'cast') {
        // 抛竿次数以「游戏真的进了 cast 相位」为准 —— 按了没生效的不算数
        st.casts++;
        const aim = st.lastAim;
        const aimTxt =
          aim && Number.isFinite(aim.pct)
            ? ` · ${aim.gold ? '黄金窝' : '鱼泡圈'} ${Math.round(aim.pct)}%（区间 ${Math.round(aim.left)}~${Math.round(aim.left + aim.width)}${aim.hit ? ' 命中' : ' 偏了'}）`
            : '';
        const depthTxt = cfg.autoDepth && Number.isFinite(st.castDepth) ? ` · 钓深 ${st.castDepth.toFixed(1)}m` : '';
        note(`抛竿 #${st.casts}（蓄力 ${Math.round(holdMsUsed)}ms${depthTxt}${aimTxt}）`);
        fishMark('cast');
        holdMsUsed = 0;
        st.lastAim = null;
      }
      if (s.phase === 'landed' && from !== 'landed') {
        st.landed++;
        const f = s.fish;
        if (f && Number.isFinite(f.kg)) {
          st.lastFish = f;
          st.best = Math.max(st.best, f.kg);
          if (Number.isFinite(f.value)) st.gold += f.value;
          note(
            `入护 #${st.landed} · ${f.name || '鱼'} ${f.kg.toFixed(2)}kg` +
              (Number.isFinite(f.value) ? ` +${f.value}🪙` : ''),
          );
        } else {
          // 兜底：卡片没渲染出来时退回读文案
          const g = /估价\s*([\d,]+)/.exec(s.msg || '') || /\+([\d,]+)\s*🪙/.exec(s.msg || '');
          if (g) st.gold += Number(g[1].replace(/,/g, ''));
          const kg = /([\d.]+)\s*kg/i.exec(s.msg || '');
          if (kg) st.best = Math.max(st.best, Number(kg[1]));
          note(`入护 #${st.landed}${s.msg ? ' · ' + s.msg.replace(/\s+/g, ' ').slice(0, 40) : ''}`);
        }
        fishMark('catch', f && f.name);
        if (f) { recordTop(f); recordRecent(f); recordSpecies(f); }
        queueSync();
        st.castDoneAt = t + rand(cfg.restMin, cfg.restMax);
      }
      if (s.phase === 'lost' && from !== 'lost') {
        st.lost++;
        note('跑鱼了');
        fishMark('miss');
        st.castDoneAt = t + rand(700, 1200);
      }
      if (s.phase === 'fight' && from !== 'fight') {
        st.lastT = NaN;
        st.lastTat = 0;
        st.dirSeen = 0;
        st.steerAt = 0;
        note('中鱼，开始收线');
      }
      if ((s.phase === 'landed' || s.phase === 'lost') && from === 'fight') steerTo(0);
      if (s.phase === 'bite' && from !== 'bite') note('黑漂！');
    }
    // 只要不在搏鱼，就不能还按着 A/D —— 相位可能从 fight 直接跳回 ready
    //（断线重连、服务端纠正状态时会），那样下一竿一开始方向就是偏的
    if (st.steerKey && s.phase !== 'fight') steerTo(0);
    st.phase = s.phase;

    if (!st.running) {
      // 自动续钓：被保护逻辑停掉之后，歇够了就自己再点一次启动
      const skip = st.stopReason === '手动' || st.stopReason === '达到设定竿数' || selling;
      if (cfg.autoResume && st.stopReason && !skip && s.inSpot) {
        const wait = (cfg.autoResumeSec || 30) * 1000;
        if (t - (st.stoppedAt || 0) > wait) {
          note(`自动续钓（上次停止原因：${st.stopReason}）`);
          start();
        }
      }
      renderStatus();
      return;
    }

    // 标签页在后台时游戏的 rAF 停了，硬按键只会白刷请求，先歇着
    if (document.hidden) {
      renderStatus();
      return;
    }

    if (selling) {
      renderStatus();
      return;
    }

    // 请求刹车：这一秒请求已经偏多，就冻结 2 秒让队列消化。
    // 注意只“不按键”，不去松开已经按着的键 —— 松手本身也是一次请求。
    if (net.rps > cfg.maxRps) {
      if (!st.brakeUntil) {
        st.brakeUntil = t + 2000;
        note(`请求 ${net.rps}/s 偏高，刹车 2 秒`);
      }
    }
    if (st.brakeUntil) {
      if (t < st.brakeUntil) {
        renderStatus();
        return;
      }
      st.brakeUntil = 0;
    }

    // 服务端在限流 / 在重试时，脚本别再加压；连续报错就指数退避，最后干脆停手
    const busyText = `${s.msg || ''} ${s.status || ''}`;
    const busyHit = /暂未确认|尚未结清|暂不可用|频繁|稍后|限流/.exec(busyText);
    if (busyHit) {
      if (!st.coolUntil) {
        st.errStreak++;
        const wait = Math.min(30000, 4000 * Math.pow(2, st.errStreak - 1));
        st.coolUntil = t + wait;
        // 把触发的那句话一起打出来，才好判断到底是限流还是本地卡住
        const at = busyHit.index;
        const snippet = busyText.slice(Math.max(0, at - 12), at + 26).replace(/\s+/g, ' ').trim();
        st.busyText = snippet;
        note(`服务端忙（${busyHit[0]}）：${snippet} → 歇 ${Math.round(wait / 1000)} 秒（第 ${st.errStreak} 次）`);
        if (st.errStreak === 3 && /尚未结清|暂未确认/.test(busyHit[0])) {
          note('提示：这是「上一笔操作没结清」，多半卡在本地。控制台跑 nnFish.diag() 看，必要时 nnFish.clearOrder() 再刷新页面');
        }
        if (st.errStreak >= 5) {
          note('连续 5 次报错，先停手 —— 刷新页面或等几分钟再启动');
          pause('连续报错');
          st.coolUntil = 0;
          st.errStreak = 0;
        }
      }
    }
    if (st.coolUntil) {
      if (t < st.coolUntil) {
        renderStatus();
        return;
      }
      st.coolUntil = 0;
    }

    // 鱼护满了：抛不出去也没意义，先整护卖掉。
    // 只在两条鱼之间动手，别把正在搏的那条扔了。
    if (
      cfg.autoSell &&
      ['ready', 'lost', 'landed'].includes(s.phase) &&
      /鱼护已满/.test(`${s.msg || ''} ${s.status || ''}`)
    ) {
      if (!st.lastSellAt || t - st.lastSellAt > 20000) {
        st.lastSellAt = t;
        runSellAll('鱼护满');
      }
      renderStatus();
      return;
    }

    // 蓄力中：要么到点松手，要么（开了自动瞄准）等蓄力条跑到鱼泡圈里再松手
    if (st.charging) {
      const elapsed = t - st.holdStart;
      let done = false;
      if (cfg.aimHotspot && st.aim) {
        const pct = readChargePct();
        // 蓄力条每帧涨一点，留 2% 余量防止冲过头
        if (pct >= 0 && pct >= st.aim.target - 2) done = true;
        if (elapsed > st.holdMs + 600) done = true; // 兜底：条没读到，按最大蓄力放
      } else if (elapsed >= st.holdMs) {
        done = true;
      }
      if (done) {
        const pct = readChargePct();
        holdOff();
        st.charging = false;
        st.lastCastAt = t;
        st.castDoneAt = 0;
        st.awaitCast = t; // 等相位离开 ready，避免重复抛竿
        holdMsUsed = elapsed;
        st.lastAim = st.aim
          ? {
              ...st.aim,
              pct,
              hit: pct >= 0 && pct >= st.aim.left - 1.5 && pct <= st.aim.left + st.aim.width + 1.5,
            }
          : null;
        st.aim = null;
        st.castStreak++;
      }
      renderStatus();
      return;
    }

    switch (s.phase) {
      case 'ready':
      case 'landed':
      case 'lost': {
        if (st.held) {
          holdOff(); // 上一轮收线没收干净，先松开再来
          break;
        }
        if (t < st.castDoneAt) break;
        if (st.awaitCast) {
          if (s.phase !== 'ready' || t - st.awaitCast > 6000) st.awaitCast = 0;
          else break;
        }
        // 上一次抛竿没生效就慢慢退避，别在限流的时候一秒钟擂一次
        if (s.phase === 'ready' && t - st.lastCastAt < 600 + st.castStreak * 900) break;
        if (cfg.maxCasts > 0 && st.casts >= cfg.maxCasts) {
          note(`已抛满 ${cfg.maxCasts} 竿，自动停`);
          pause('达到设定竿数');
          break;
        }
        if (st.castStreak >= 3) {
          note('抛竿连续 3 次没反应，先停下（按键没生效 / 被限流）');
          pause('抛竿未生效');
          break;
        }
        // 每次抛竿前都按鱼泡圈重设钓深：
        //   · 鱼泡圈每 60~90 秒换位置、深度提示（偏浅层/偏中层/偏近底）也会变
        //   · 滑杆只在 ready 视图里渲染，拿不到就等它一帧，别拿着旧深度抛出去
        if (cfg.autoDepth) {
          const want = depthTarget();
          if (want == null) {
            if (!st.depthWaitAt) st.depthWaitAt = t;
            if (t - st.depthWaitAt < 1500) break; // 等滑杆渲染出来
            st.depthWaitAt = 0;
          } else {
            st.depthWaitAt = 0;
            st.castDepth = want;
            // 即使值没变也走一次，保证滑杆和鱼泡圈同步
            setDepth(want);
            if (st.depthShown !== want) {
              st.depthShown = want;
              note(`钓深调到 ${want.toFixed(1)} m（跟随鱼泡圈）`);
            }
          }
        }
        blurPanel();
        if (holdOn()) {
          st.charging = true;
          st.holdStart = t;
          // 兜底用的最大蓄力时长
          st.holdMs =
            cfg.chargeMs >= FULL_CHARGE_MS
              ? Math.round(rand(cfg.chargeMs, cfg.chargeMs + 250))
              : Math.round(rand(cfg.chargeMs - 90, cfg.chargeMs + 90));
          // 自动瞄准：读鱼泡圈在高光条上的区间，取中点当目标
          const zone = cfg.aimHotspot ? readHotspotZone() : null;
          st.aim = zone
            ? { target: zone.left + zone.width * 0.45, left: zone.left, width: zone.width, gold: zone.gold }
            : null;
        }
        break;
      }

      case 'bite': {
        if (!st.strikeAt) {
          st.strikeAt = t;
          blurPanel();
          fire('Space', 'keydown');
          st.held = true;
        } else if (t - st.strikeAt >= cfg.strikeDelayMs) {
          fire('Space', 'keyup');
          st.held = false;
          st.strikeAt = 0;
        }
        break;
      }

      case 'fight': {
        if (st.strikeAt) {
          fire('Space', 'keyup');
          st.held = false;
          st.strikeAt = 0;
        }

        // 控竿：鱼的左右会来回闪，而每次改 steer 游戏都要多发一个 tick 请求。
        // 规则：
        //   · dir=0（这帧读不到方向）当成「没消息」，保持现在的动作，不重置计时
        //   · 方向稳定 400ms 才动，两次改动至少隔 700ms
        if (cfg.steer && s.dir !== 0) {
          if (s.dir !== st.dirSeen) {
            st.dirSeen = s.dir;
            st.dirAt = t;
          }
          if (t - st.dirAt > 400 && t - st.steerAt > 700) {
            steerTo(s.dir); // 内部会去重，同一个方向不会重复按
            st.steerAt = t;
          }
        }

        // 钓鱼 2.0 的搏鱼多了「张力绿区 45%~82%」：
        //   · 绿区里收线有速度加成，鱼体力掉得快
        //   · 超过 94% 会累积过载，最后断线
        // 「一直按住」还留着，但加一道硬保护：张力过 90% 立刻松手。
        if (cfg.alwaysReel) {
          const tt = s.tension;
          if (Number.isFinite(tt) && tt > 0.9) {
            if (holdOff()) note(`张力 ${Math.round(tt * 100)}% 偏高，先松一下`);
            break;
          }
          if (!st.held && holdOn()) note('开始收线（一直按住）');
          break;
        }

        // 下面这套「张力保护」只在关掉「一直收线」时才会用到
        // 每次切换收线状态都会多发一个 tick 请求，别切太勤（约 3 次/秒）
        if (t - st.lastToggleAt < 320) break;

        let tension = s.tension;
        if (Number.isNaN(tension)) {
          tension = s.load === 'high' ? 0.95 : s.load === 'slack' ? 0.1 : 0.5;
        }

        // 张力斜率：鱼「冲刺」时张力会窜升，等它撞上上限再松手就晚了
        let slope = 0;
        if (Number.isFinite(st.lastT) && t - st.lastTat > 40) {
          slope = (tension - st.lastT) / ((t - st.lastTat) / 1000);
        }
        st.lastT = tension;
        st.lastTat = t;

        const surging = slope > 0.35 && tension > 0.55;
        if (tension > cfg.tensionHigh || (surging && tension > 0.6)) {
          if (holdOff()) {
            st.lastToggleAt = t;
            note(`${surging ? '冲刺泄力' : '泄力'} ${Math.round(tension * 100)}%`);
          }
        } else if (tension < cfg.tensionLow) {
          if (holdOn()) {
            st.lastToggleAt = t;
            note(`收线 ${Math.round(tension * 100)}%`);
          }
        }
        break;
      }

      case 'wait':
      case 'nibble': {
        // 钓鱼 2.0：等口 / 试饵阶段按空格 = 提前提竿 = 惊鱼，
        // 累计 3~4 次直接「鱼已受惊游走」判跑鱼。所以这里绝对不能再去提竿重抛，
        // 只负责把上一轮没收完的键松开。
        if (st.held) {
          holdOff();
          break;
        }
        if (cfg.steer) steerTo(0);
        if ((t - st.phaseSince) / 1000 > cfg.waitTimeoutS) {
          note('等口超时：不会自动提竿（提竿会惊鱼），等鱼来或者手动收竿');
          st.phaseSince = t;
        }
        break;
      }

      default:
        break;
    }
    renderStatus();
  }

  // ───────────────────────── 控制 ─────────────────────────

  function start() {
    if (st.running) return;
    const s = readFishing();
    if (!s.inSpot) {
      note('还没在钓点：走到江边钓点，按 E 入座');
      return;
    }
    // 暂停期间相位可能已经推进了（比如人机验证是在「已入护」那一帧弹出来的）。
    // 这里必须把 prevPhase 接回当前相位，否则「恢复」会被当成一次新的相位变化，
    // 同一条鱼 / 同一竿会被重复计入。
    const resumePhase = st.phase;
    st.running = true;
    st.userStopped = false;
    st.stopReason = '';
    st.stoppedAt = 0;
    st.startedAt = now();
    st.phase = resumePhase;
    st.prevPhase = resumePhase;
    // 等口超时是按 phaseSince 算的，接着一个几十分钟前的计时会立刻触发重抛
    st.phaseSince = now();
    st.dirSeen = 0;
    st.steerAt = 0;
    st.lastToggleAt = 0;
    st.lastCastAt = 0;
    st.castDoneAt = 0;
    st.awaitCast = 0;
    st.charging = false;
    st.held = false;
    // 上一局攒下的失败/退避计数必须清掉，否则一点启动就会当场又停
    st.castStreak = 0;
    st.errStreak = 0;
    st.coolUntil = 0;
    st.brakeUntil = 0;
    note('开始挂机');
    renderStatus();
  }

  function pause(reason) {
    // 卖鱼过程中 st.running 已经被临时置 false，这时点「停止」也要有效
    if (!st.running && !selling) return;
    if (reason === '手动' || reason === '达到设定竿数') captchaResume = false; // 用户自己不想钓了，别再自动续
    st.running = false;
    st.stopReason = reason || '手动';
    st.stoppedAt = now();
    st.userStopped = true; // 记住是用户要停的，卖完别自作主张恢复
    st.charging = false;
    holdOff();
    steerTo(0);
    st.strikeAt = 0;
    if (reason) note('已停止：' + reason);
    renderStatus();
  }

  function toggle() {
    if (st.running) pause('手动');
    else start();
  }

  /**
   * 全部清零：本场计数（抛竿 / 入护 / 跑鱼 / 收益 / 最大 / 上次）
   * + 收益前 10 条历史（连本地存储一起删）。一次性，不做二次确认。
   */
  function resetAll() {
    st.casts = 0;
    st.landed = 0;
    st.lost = 0;
    st.gold = 0;
    st.best = 0;
    st.lastFish = null;
    st.castStreak = 0;
    st.errStreak = 0;
    st.castDoneAt = 0;
    st.awaitCast = 0;
    st.startedAt = st.running ? now() : 0;
    holdMsUsed = 0;
    topFish = [];
    recentFish = [];
    species = {};
    try {
      localStorage.removeItem(TOP_KEY);
      localStorage.removeItem(RECENT_KEY);
      localStorage.removeItem(SPECIES_KEY);
    } catch {}
    renderTop();
    renderRecent();
    renderSpecies();
    renderStatus();
    note('已全部清零（计数 + 收益前 10）');
  }

  // ───────────────────────── 整护出售 ─────────────────────────

  /**
   * 鱼护满了以后：按 Y 开鱼护 → 点「整护出售」→ 再按 Y 关掉 → 接着钓。
   * 出售按钮是游戏自己渲染的 <button data-action="sellAll">，这里只是点它一下，
   * 走的是和手动卖鱼完全相同的那条命令（type:"sell"）。
   */
  let selling = false;
  let holdMsUsed = 0; // 上一次松手时的蓄力时长，等相位进 cast 再写进日志

  async function runSellAll(reason) {
    if (selling) return false;
    selling = true;
    const resume = st.running;
    st.running = false;
    st.charging = false;
    holdOff();
    steerTo(0);
    st.userStopped = false; // 这次卖鱼是新开始的，先清掉上一轮的停止意图
    note('整护出售' + (reason ? '（' + reason + '）' : ''));
    renderStatus();
    try {
      fire('KeyY', 'keydown');
      fire('KeyY', 'keyup');
      await sleep(800);
      const btn = document.querySelector('#fishing-ui button[data-action="sellAll"]');
      if (!btn) {
        note('没找到鱼护界面，出售取消');
        return false;
      }
      btn.click();
      await sleep(1600);
      fire('KeyY', 'keydown');
      fire('KeyY', 'keyup');
      await sleep(500);
      note(st.userStopped ? '出售完成（你已点停止，不再继续）' : '出售完成，继续钓');
      return true;
    } catch (e) {
      note('出售出错：' + (e && e.message ? e.message : e));
      return false;
    } finally {
      selling = false;
      // 只有“卖之前在跑”且“期间用户没点停止”才自动继续
      if (resume && !st.userStopped) {
        st.running = true;
        st.lastCastAt = 0;
        st.castDoneAt = 0;
        st.awaitCast = 0;
      }
      renderStatus();
    }
  }

  // ───────────────────────── 面板 ─────────────────────────

  let panel = null;
  let refs = {};

  const CSS = `
  .nnf-root{position:fixed;left:14px;bottom:14px;z-index:2147483646;width:326px;
    display:flex;flex-direction:column;max-height:calc(100vh - 16px);
    font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Microsoft YaHei",system-ui,sans-serif;
    font-size:calc(14px * var(--nnf-fs,1));line-height:1.45;
    --accent:#2E6E6E;
    --bg:#F2F2F7;--card:#FFFFFF;--text:#1C1C1E;--sub:#6E6E73;
    --hair:rgba(60,60,67,.13);--fill:rgba(120,120,128,.16);
    --shadow:0 20px 44px rgba(0,0,0,.20);
    --accent-soft:color-mix(in srgb,var(--accent) 14%,transparent);
    --accent-text:color-mix(in srgb,var(--accent) 82%,#000);
    color:var(--text);pointer-events:auto;user-select:none;-webkit-font-smoothing:antialiased;color-scheme:light}
  .nnf-root[data-theme="dark"]{color-scheme:dark;
    --bg:#141518;--card:#22242A;--text:#F2F3F5;--sub:#9A9CA3;
    --hair:rgba(255,255,255,.10);--fill:rgba(120,120,128,.30);
    --shadow:0 20px 48px rgba(0,0,0,.6);
    --accent-soft:color-mix(in srgb,var(--accent) 26%,transparent);
    --accent-text:color-mix(in srgb,var(--accent) 45%,#fff)}
  .nnf-root *{box-sizing:border-box}
  .nnf-card{flex:1 1 auto;min-height:0;width:100%;display:flex;flex-direction:column;
    background:var(--bg);border-radius:16px;overflow:hidden;
    box-shadow:var(--shadow),0 0 0 1px var(--hair) inset}
  .nnf-head{display:flex;align-items:center;gap:.45em;padding:.55em .65em .55em .8em;
    flex:0 0 auto;cursor:move;touch-action:none;background:var(--card);
    border-bottom:1px solid var(--hair)}
  .nnf-head:hover{background:color-mix(in srgb,var(--card) 92%,var(--text) 2%)}
  .nnf-head.dragging{cursor:grabbing}
  .nnf-dot{width:.5em;height:.5em;border-radius:50%;background:#9A9CA3;flex:0 0 auto}
  .nnf-dot.on{background:var(--accent);box-shadow:0 0 0 .24em var(--accent-soft)}
  .nnf-dot.warn{background:#E5A63B}
  .nnf-title{flex:1;font-size:.82em;font-weight:600;letter-spacing:.01em;
    color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .nnf-iconbtn{cursor:pointer;border:0;background:none;color:var(--sub);font:inherit;
    font-size:.95em;line-height:1.6;padding:0 .3em;border-radius:.5em;transition:background .12s,color .12s}
  .nnf-iconbtn:hover{color:var(--text);background:var(--fill)}
  .nnf-main{display:flex;min-height:0;flex:1 1 auto;background:var(--bg)}
  .nnf-rail{flex:0 0 58px;display:flex;flex-direction:column;gap:3px;padding:.4em .3em;
    background:var(--card);border-right:1px solid var(--hair)}
  .nnf-tab{display:flex;flex-direction:column;align-items:center;gap:.12em;
    padding:.5em .1em;border:0;background:none;color:var(--sub);font:inherit;font-size:.66em;
    border-radius:.7em;cursor:pointer;transition:background .12s,color .12s}
  .nnf-tab .ico{font-size:1.5em;line-height:1.05}
  .nnf-tab:hover{background:var(--fill)}
  .nnf-tab.is-on{color:var(--accent-text);background:var(--accent-soft)}
  .nnf-panes{flex:1 1 auto;min-width:0;display:flex;flex-direction:column}
  .nnf-pane{flex:1 1 auto;min-height:0;overflow:auto;padding:.6em .7em .7em;overscroll-behavior:contain}
  .nnf-pane[hidden]{display:none}
  .nnf-row{display:flex;align-items:baseline;justify-content:space-between;gap:.5em;
    margin-bottom:.05em;white-space:nowrap}
  .nnf-phase{font-size:1.12em;font-weight:650;color:var(--accent-text);
    overflow:hidden;text-overflow:ellipsis;letter-spacing:.01em}
  .nnf-clock{font-size:.74em;color:var(--sub);flex:0 0 auto;font-variant-numeric:tabular-nums}
  .nnf-row2{display:flex;gap:.4em;margin-bottom:.55em;font-size:.78em;color:var(--sub);
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}
  .nnf-sub{color:var(--sub)}
  .nnf-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:.35em;margin:0 0 .5em}
  .nnf-stat{background:var(--card);border-radius:.8em;padding:.4em .2em .34em;text-align:center;min-width:0;
    box-shadow:0 0 0 1px var(--hair) inset}
  .nnf-stat b{display:block;font-size:1.02em;font-weight:650;line-height:1.15;color:var(--text);
    font-variant-numeric:tabular-nums;letter-spacing:.01em}
  .nnf-stat span{font-size:.68em;color:var(--sub)}
  .nnf-last{color:var(--sub);font-size:.76em;margin:0 0 .5em;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .nnf-btns{display:flex;gap:.35em;margin-bottom:.45em}
  .nnf-btn{flex:1;cursor:pointer;font:inherit;font-size:.82em;font-weight:600;padding:.5em 0;
    border-radius:.7em;border:0;background:var(--card);color:var(--text);
    box-shadow:0 0 0 1px var(--hair) inset;transition:background .12s,transform .06s}
  .nnf-btn:hover{background:color-mix(in srgb,var(--card) 88%,var(--text) 6%)}
  .nnf-btn:active{transform:scale(.975)}
  .nnf-btn.primary{background:var(--accent);color:#fff;
    box-shadow:0 0 0 1px color-mix(in srgb,var(--accent) 60%,#000) inset}
  .nnf-btn.primary:hover{background:color-mix(in srgb,var(--accent) 88%,#000)}
  .nnf-btn.stop{color:#D4544C}
  .nnf-root[data-theme="dark"] .nnf-btn.stop{color:#FF8A80}
  .nnf-btn.ghost{font-weight:500;color:var(--sub)}
  .nnf-net{color:var(--sub);font-size:.72em;margin:0 0 .45em;font-variant-numeric:tabular-nums}
  .nnf-net.hot{color:#E0713C}
  .nnf-root[data-theme="dark"] .nnf-net.hot{color:#FF9C6E}
  .nnf-log{border-top:1px solid var(--hair);padding-top:.45em;max-height:6.4em;overflow:hidden;
    color:var(--sub);font-size:.72em;line-height:1.65;
    font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
  .nnf-log div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .nnf-log div:first-child{color:var(--text)}
  .nnf-grouptitle{font-size:.7em;color:var(--sub);text-transform:uppercase;letter-spacing:.06em;
    margin:.55em .25em .3em}
  .nnf-group{background:var(--card);border-radius:.85em;overflow:hidden;
    box-shadow:0 0 0 1px var(--hair) inset;margin-bottom:.55em}
  .nnf-rowitem{display:flex;align-items:center;justify-content:space-between;gap:.6em;
    padding:.55em .7em;font-size:.86em;border-bottom:1px solid var(--hair)}
  .nnf-rowitem:last-child{border-bottom:0}
  .nnf-rowitem .k{color:var(--text);white-space:nowrap}
  .nnf-rowitem .v{color:var(--sub);font-variant-numeric:tabular-nums}
  .nnf-rowitem .v[data-check]{white-space:normal;max-width:64%;text-align:right;line-height:1.35}
  .nnf-list{padding:.15em .1em}
  .nnf-toprow{display:grid;grid-template-columns:1.4em 1fr 3.6em 3.8em;gap:.35em;
    padding:.36em .6em;font-size:.8em;color:var(--sub);line-height:1.4;
    font-variant-numeric:tabular-nums;border-bottom:1px solid var(--hair)}
  .nnf-toprow:last-child{border-bottom:0}
  .nnf-toprow .rk{color:var(--sub);text-align:right;opacity:.7}
  .nnf-toprow .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text)}
  .nnf-toprow .kg{text-align:right}
  .nnf-toprow .val{text-align:right;color:#B8862F;font-weight:600}
  .nnf-root[data-theme="dark"] .nnf-toprow .val{color:#E5C87B}
  .nnf-toprow.first .nm{font-weight:650}
  .nnf-toprow.recent{grid-template-columns:5.2em 1fr 3.6em 3.6em}
  .nnf-toprow .tm{color:var(--sub);opacity:.75;font-variant-numeric:tabular-nums}
  .nnf-table{padding:.1em 0}
  .nnf-thead,.nnf-trow{display:grid;grid-template-columns:1fr 3.2em 4.6em 3.8em;gap:.4em;
    padding:.42em .7em;font-size:.8em;font-variant-numeric:tabular-nums;align-items:center}
  .nnf-thead{color:var(--sub);font-size:.7em;letter-spacing:.04em;
    border-bottom:1px solid var(--hair);background:color-mix(in srgb,var(--card) 88%,var(--text) 3%)}
  .nnf-trow{border-bottom:1px solid var(--hair)}
  .nnf-trow:last-child{border-bottom:0}
  .nnf-thead .c,.nnf-trow .c{text-align:right}
  .nnf-trow .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text)}
  .nnf-trow .tot{color:#B8862F;font-weight:600}
  .nnf-root[data-theme="dark"] .nnf-trow .tot{color:#E5C87B}  .nnf-empty{padding:.9em .7em;text-align:center;color:var(--sub);font-size:.78em}
  .nnf-param{display:grid;grid-template-columns:4.4em 1fr auto;align-items:center;gap:.5em;
    padding:.42em .7em;border-bottom:1px solid var(--hair);font-size:.8em}
  .nnf-param:last-child{border-bottom:0}
  .nnf-param label{white-space:nowrap;color:var(--text)}
  .nnf-param input[type=range]{width:100%;accent-color:var(--accent);height:1em;margin:0}
  .nnf-param input[type=number]{width:100%;background:var(--fill);border:0;border-radius:.4em;
    color:var(--text);font:inherit;font-size:.95em;padding:.15em .4em;text-align:right}
  .nnf-param .val{text-align:right;color:var(--sub);font-variant-numeric:tabular-nums;white-space:nowrap}
  .nnf-sw{appearance:none;-webkit-appearance:none;width:2.9em;height:1.72em;border-radius:.86em;
    background:var(--fill);position:relative;cursor:pointer;transition:background .18s;flex:0 0 auto;margin:0}
  .nnf-sw:checked{background:var(--accent)}
  .nnf-sw:before{content:'';position:absolute;top:.14em;left:.14em;width:1.44em;height:1.44em;
    border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.28);transition:transform .18s}
  .nnf-sw:checked:before{transform:translateX(1.18em)}
  .nnf-seg{display:inline-flex;background:var(--fill);border-radius:.55em;padding:.15em;gap:.1em}
  .nnf-seg button{border:0;background:none;font:inherit;font-size:.76em;color:var(--sub);
    padding:.25em .8em;border-radius:.45em;cursor:pointer}
  .nnf-seg button.is-on{background:var(--card);color:var(--text);font-weight:600;
    box-shadow:0 1px 3px rgba(0,0,0,.16)}
  .nnf-swatches{display:grid;grid-template-columns:repeat(5,1fr);gap:.35em;padding:.6em .55em}
  .nnf-switem{display:flex;flex-direction:column;align-items:center;gap:.25em;background:none;
    border:0;font:inherit;font-size:.66em;color:var(--sub);cursor:pointer;padding:.1em 0;border-radius:.5em}
  .nnf-switem i{width:1.75em;height:1.75em;border-radius:50%;display:block;
    box-shadow:0 0 0 1px rgba(0,0,0,.10) inset;transition:transform .12s}
  .nnf-switem:hover i{transform:scale(1.08)}
  .nnf-switem.is-on{color:var(--text)}
  .nnf-switem.is-on i{box-shadow:0 0 0 2px var(--card),0 0 0 3.5px var(--accent)}
  .nnf-mini{display:flex;gap:.35em;padding:.55em .7em}
  .nnf-mini .nnf-btn{font-size:.76em;padding:.45em 0}
  .nnf-hide{display:none}
  .nnf-root.folded .nnf-rs,.nnf-root.folded .nnf-grip{display:none}
  .nnf-rs{position:absolute;z-index:6;touch-action:none}
  .nnf-rs.n{top:-4px;left:10px;right:10px;height:9px;cursor:ns-resize}
  .nnf-rs.s{bottom:-4px;left:10px;right:10px;height:9px;cursor:ns-resize}
  .nnf-rs.w{left:-4px;top:10px;bottom:10px;width:9px;cursor:ew-resize}
  .nnf-rs.e{right:-4px;top:10px;bottom:10px;width:9px;cursor:ew-resize}
  .nnf-rs.nw{left:-4px;top:-4px;width:14px;height:14px;cursor:nwse-resize}
  .nnf-rs.ne{right:-4px;top:-4px;width:14px;height:14px;cursor:nesw-resize}
  .nnf-rs.sw{left:-4px;bottom:-4px;width:14px;height:14px;cursor:nesw-resize}
  .nnf-rs.se{right:-4px;bottom:-4px;width:14px;height:14px;cursor:nwse-resize}
  .nnf-grip{position:absolute;right:5px;bottom:5px;width:9px;height:9px;pointer-events:none;
    border-right:2px solid var(--sub);border-bottom:2px solid var(--sub);
    border-bottom-right-radius:3px;opacity:.45}
  .nnf-root.resizing .nnf-grip{opacity:.9;border-color:var(--accent)}
  `;

  // ── 拖动 / 位置记忆 ──

  function movePanelTo(x, y) {
    if (!panel) return null;
    const r = panel.getBoundingClientRect();
    const w = r.width || 326;
    const h = r.height || 220;
    const nx = Math.min(Math.max(4, Math.round(x)), Math.max(4, window.innerWidth - w - 4));
    const ny = Math.min(Math.max(4, Math.round(y)), Math.max(4, window.innerHeight - h - 4));
    panel.style.left = nx + 'px';
    panel.style.top = ny + 'px';
    panel.style.bottom = 'auto';
    return { x: nx, y: ny };
  }

  function applyPanelPos() {
    const p = cfg.panelPos;
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    movePanelTo(p.x, p.y);
  }

  function resetPanelPos() {
    cfg.panelPos = null;
    saveCfg();
    if (panel) {
      panel.style.left = '14px';
      panel.style.top = 'auto';
      panel.style.bottom = '14px';
    }
  }

  // ── 尺寸（拖边框改，不是整体缩放） ──
  let folded = false;
  const MIN_W = 240;
  const MIN_H = 150;

  // 字号：所有尺寸都用 em，改一个 CSS 变量就整体缩放
  function applyFont() {
    if (!panel) return;
    panel.style.setProperty('--nnf-fs', String(cfg.fontScale || 1));
  }

  function setFont(v) {
    cfg.fontScale = Math.min(1.35, Math.max(0.85, Math.round(v * 100) / 100));
    saveCfg();
    applyFont();
    syncFontVal();
    clampPanelIntoView();
    return cfg.fontScale;
  }

  function applySize() {
    if (!panel) return;
    const s = cfg.panelSize;
    if (s && Number.isFinite(s.w) && Number.isFinite(s.h)) {
      panel.style.width = Math.max(MIN_W, s.w) + 'px';
      panel.style.height = Math.max(MIN_H, s.h) + 'px';
    }
    if (cfg.panelPos) movePanelTo(cfg.panelPos.x, cfg.panelPos.y);
  }

  function clampPanelIntoView() {
    if (!panel) return;
    const r = panel.getBoundingClientRect();
    const x = Math.min(Math.max(4, r.left), Math.max(4, window.innerWidth - r.width - 4));
    const y = Math.min(Math.max(4, r.top), Math.max(4, window.innerHeight - r.height - 4));
    panel.style.left = Math.round(x) + 'px';
    panel.style.top = Math.round(y) + 'px';
    panel.style.bottom = 'auto';
  }

  function setSize(w, h) {
    if (!panel) return;
    panel.style.left = panel.getBoundingClientRect().left + 'px';
    panel.style.top = panel.getBoundingClientRect().top + 'px';
    panel.style.bottom = 'auto';
    panel.style.width = Math.max(MIN_W, Math.round(w)) + 'px';
    panel.style.height = Math.max(MIN_H, Math.round(h)) + 'px';
    clampPanelIntoView();
    const r = panel.getBoundingClientRect();
    cfg.panelSize = { w: Math.round(r.width), h: Math.round(r.height) };
    cfg.panelPos = { x: Math.round(r.left), y: Math.round(r.top) };
    saveCfg();
  }

  function resetSize() {
    cfg.panelSize = null;
    saveCfg();
    if (panel) {
      panel.style.width = '326px';
      panel.style.height = '';
    }
    applySize();
    renderStatus();
  }

  // ── 主题 / 配色 / 分页 ──

  // 两套配色方案，一套 5 个颜色（就是参考图里的上下两排）
  const GROUPS = {
    cool: {
      name: '冷色',
      colors: [
        ['墨绿', '#1A3A3A'], ['孔雀绿', '#2E6E6E'], ['极光', '#5A8E9E'],
        ['星云紫', '#8E6E9E'], ['紫霞', '#B888C4'],
      ],
    },
    warm: {
      name: '暖色',
      colors: [
        ['暮紫', '#3E2564'], ['烟霞', '#7B5E8E'], ['暮光', '#B898A0'],
        ['杏暖', '#D4B896'], ['蜜金', '#E5C87B'],
      ],
    },
  };
  const ALL_HEX = Object.values(GROUPS).flatMap((g) => g.colors.map((c) => c[1].toLowerCase()));

  function applyTheme() {
    if (!panel) return;
    const t = cfg.theme === 'light' ? 'light' : 'dark';
    panel.dataset.theme = t;
    panel.style.setProperty('--accent', cfg.accent || '#2E6E6E');
    const seg = panel.querySelector('[data-themeseg]');
    if (seg) for (const b of seg.querySelectorAll('[data-theme]')) b.classList.toggle('is-on', b.dataset.theme === t);
  }

  function setTheme(v) {
    cfg.theme = v === 'light' ? 'light' : 'dark';
    saveCfg();
    applyTheme();
  }

  function curGroup() {
    return cfg.colorGroup === 'warm' ? 'warm' : 'cool';
  }

  function renderSwatches() {
    if (!panel) return;
    const box = panel.querySelector('[data-swatches]');
    if (!box) return;
    const g = curGroup();
    const cur = String(cfg.accent || '').toLowerCase();
    box.innerHTML = GROUPS[g].colors
      .map(
        ([name, hex]) =>
          '<button class="nnf-switem' + (hex.toLowerCase() === cur ? ' is-on' : '') + '" data-accent="' + hex +
          '" title="' + name + ' ' + hex + '"><i style="background:' + hex + '"></i><span>' + name + '</span></button>',
      )
      .join('');
    for (const b of box.querySelectorAll('[data-accent]')) {
      b.addEventListener('click', () => {
        cfg.accent = b.dataset.accent;
        cfg[g === 'warm' ? 'accentWarm' : 'accentCool'] = b.dataset.accent;
        saveCfg();
        applyTheme();
        renderSwatches();
      });
    }
    const seg = panel.querySelector('[data-groupseg]');
    if (seg) for (const b of seg.querySelectorAll('[data-group]')) b.classList.toggle('is-on', b.dataset.group === g);
  }

  function setGroup(g) {
    cfg.colorGroup = g === 'warm' ? 'warm' : 'cool';
    // 切组时不沿用另一组的颜色，各自记住各自的选择
    cfg.accent = cfg[cfg.colorGroup === 'warm' ? 'accentWarm' : 'accentCool'] || GROUPS[cfg.colorGroup].colors[1][1];
    saveCfg();
    applyTheme();
    renderSwatches();
  }

  function showPage(name, remember) {
    if (!panel) return;
    const page = ['home', 'stats', 'settings'].includes(name) ? name : 'home';
    for (const b of panel.querySelectorAll('[data-page]')) b.classList.toggle('is-on', b.dataset.page === page);
    for (const s of panel.querySelectorAll('[data-pane]')) s.hidden = s.dataset.pane !== page;
    if (remember) {
      cfg.page = page;
      saveCfg();
    }
  }

  function syncFontVal() {
    const v = panel && panel.querySelector('[data-fontval]');
    if (v) v.textContent = Math.round((cfg.fontScale || 1) * 100) + '%';
  }
  // 8 个方向的拖拽：上/下/左/右 + 四个角
  function initResize() {
    for (const dir of ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se']) {
      const h = panel.querySelector(`[data-rs="${dir}"]`);
      if (!h) continue;
      let start = null;

      h.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const r = panel.getBoundingClientRect();
        // 第一次拖动时把 auto 高度定住，不然往下拖没有基准
        panel.style.width = Math.round(r.width) + 'px';
        panel.style.height = Math.round(r.height) + 'px';
        panel.style.left = Math.round(r.left) + 'px';
        panel.style.top = Math.round(r.top) + 'px';
        panel.style.bottom = 'auto';
        start = { x: e.clientX, y: e.clientY, l: r.left, t: r.top, w: r.width, h: r.height, dir };
        panel.classList.add('resizing');
        try {
          h.setPointerCapture(e.pointerId);
        } catch {}
        e.preventDefault();
        e.stopPropagation();
      });

      h.addEventListener('pointermove', (e) => {
        if (!start) return;
        resizeTo(start, e.clientX - start.x, e.clientY - start.y);
        e.preventDefault();
        e.stopPropagation();
      });

      const end = (e) => {
        if (!start) return;
        start = null;
        panel.classList.remove('resizing');
        try {
          h.releasePointerCapture(e.pointerId);
        } catch {}
        const r = panel.getBoundingClientRect();
        cfg.panelSize = { w: Math.round(r.width), h: Math.round(r.height) };
        cfg.panelPos = { x: Math.round(r.left), y: Math.round(r.top) };
        saveCfg();
      };
      h.addEventListener('pointerup', end);
      h.addEventListener('pointercancel', end);
    }
  }

  function resizeTo(start, dx, dy) {
    let { l, t, w, h } = start;
    const d = start.dir;
    if (d.includes('e')) w = start.w + dx;
    if (d.includes('s')) h = start.h + dy;
    if (d.includes('w')) {
      w = start.w - dx;
      l = start.l + dx;
    }
    if (d.includes('n')) {
      h = start.h - dy;
      t = start.t + dy;
    }

    // 最小尺寸：往左/上拖时要把原点一起顶回来
    if (w < MIN_W) {
      if (d.includes('w')) l = start.l + (start.w - MIN_W);
      w = MIN_W;
    }
    if (h < MIN_H) {
      if (d.includes('n')) t = start.t + (start.h - MIN_H);
      h = MIN_H;
    }

    // 不出窗口
    if (l < 4) {
      w += l - 4;
      l = 4;
    }
    if (t < 4) {
      h += t - 4;
      t = 4;
    }
    w = Math.min(w, window.innerWidth - l - 4);
    h = Math.min(h, window.innerHeight - t - 4);

    panel.style.left = Math.round(l) + 'px';
    panel.style.top = Math.round(t) + 'px';
    panel.style.bottom = 'auto';
    panel.style.width = Math.round(w) + 'px';
    panel.style.height = Math.round(h) + 'px';
  }

  function initDrag() {
    const head = panel.querySelector('[data-drag]');
    if (!head) return;
    let off = null;
    let last = null;

    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return;
      const r = panel.getBoundingClientRect();
      off = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      last = { x: r.left, y: r.top };
      head.classList.add('dragging');
      try {
        head.setPointerCapture(e.pointerId);
      } catch {}
      e.preventDefault();
      e.stopPropagation();
    });

    head.addEventListener('pointermove', (e) => {
      if (!off) return;
      const p = movePanelTo(e.clientX - off.dx, e.clientY - off.dy);
      if (p) last = p;
      e.preventDefault();
      e.stopPropagation();
    });

    const end = (e) => {
      if (!off) return;
      off = null;
      head.classList.remove('dragging');
      try {
        head.releasePointerCapture(e.pointerId);
      } catch {}
      if (last) {
        cfg.panelPos = last;
        saveCfg();
      }
    };
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);

    head.addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return;
      resetPanelPos();
      note('面板已回到左下角');
    });

    window.addEventListener('resize', () => {
      if (cfg.panelPos) movePanelTo(cfg.panelPos.x, cfg.panelPos.y);
    });
  }

  function mount() {
    if (!document.body) return;
    if (!document.getElementById('nnf-style')) {
      const style = document.createElement('style');
      style.id = 'nnf-style';
      style.textContent = CSS;
      document.head.appendChild(style);
    }
    panel = document.createElement('div');
    panel.className = 'nnf-root';
    panel.id = 'nnf-root';
    panel.innerHTML = `
      <div class="nnf-card">
        <div class="nnf-head" data-drag title="按住拖动 · 双击回到左下角">
          <span class="nnf-dot" data-dot></span>
          <span class="nnf-title">邕江 · 自动钓鱼</span>
          <button class="nnf-iconbtn" data-reset title="全部清零：计数 + 收益前 10">⟳</button>
          <button class="nnf-iconbtn" data-fold title="收起面板（F6）">—</button>
        </div>
        <div class="nnf-main">
          <nav class="nnf-rail">
            <button class="nnf-tab is-on" data-page="home" title="概览"><span class="ico">◉</span><span>概览</span></button>
            <button class="nnf-tab" data-page="stats" title="收益"><span class="ico">★</span><span>收益</span></button>
            <button class="nnf-tab" data-page="settings" title="设置"><span class="ico">⚙</span><span>设置</span></button>
          </nav>
          <div class="nnf-panes">

            <section class="nnf-pane" data-pane="home">
              <div class="nnf-row">
                <span class="nnf-phase" data-phase>—</span>
                <span class="nnf-clock" data-clock></span>
              </div>
              <div class="nnf-row2"><span data-tension></span></div>
              <div class="nnf-grid">
                <div class="nnf-stat"><b data-casts>0</b><span>抛竿</span></div>
                <div class="nnf-stat"><b data-landed>0</b><span>入护</span></div>
                <div class="nnf-stat"><b data-lost>0</b><span>跑鱼</span></div>
                <div class="nnf-stat"><b data-gold>0</b><span>收益</span></div>
              </div>
              <div class="nnf-last" data-lastfish>还没上鱼</div>
              <div class="nnf-btns">
                <button class="nnf-btn primary" data-start>启动</button>
                <button class="nnf-btn stop" data-stop>停止</button>
                <button class="nnf-btn ghost" data-keepnet title="打开鱼护（Y）">鱼护</button>
                <button class="nnf-btn ghost" data-sell title="开鱼护 → 整护出售 → 关掉">卖鱼</button>
              </div>
              <div class="nnf-net" data-net></div>
              <div class="nnf-log" data-log></div>
            </section>

            <section class="nnf-pane" data-pane="stats" hidden>
              <div class="nnf-grouptitle">收益前 10 条</div>
              <div class="nnf-group"><div class="nnf-list" data-top></div></div>
              <div class="nnf-grouptitle">最近上鱼</div>
              <div class="nnf-group"><div class="nnf-list" data-recent></div></div>
              <div class="nnf-grouptitle">按鱼种汇总</div>
              <div class="nnf-group"><div class="nnf-table" data-species></div></div>
              <div class="nnf-grouptitle">累计</div>
              <div class="nnf-group">
                <div class="nnf-rowitem"><span class="k">累计收益</span><span class="v" data-total>0 🪙</span></div>
                <div class="nnf-rowitem"><span class="k">入护 / 抛竿</span><span class="v" data-ratio>0 / 0</span></div>
                <div class="nnf-rowitem"><span class="k">最大单条</span><span class="v" data-best>—</span></div>
              </div>
            </section>

            <section class="nnf-pane" data-pane="settings" hidden>
              <div class="nnf-grouptitle">外观</div>
              <div class="nnf-group">
                <div class="nnf-rowitem">
                  <span class="k">主题</span>
                  <span class="nnf-seg" data-themeseg>
                    <button data-theme="dark" class="is-on">深色</button>
                    <button data-theme="light">浅色</button>
                  </span>
                </div>
                <div class="nnf-rowitem">
                  <span class="k">配色方案</span>
                  <span class="nnf-seg" data-groupseg>
                    <button data-group="cool" class="is-on">冷色</button>
                    <button data-group="warm">暖色</button>
                  </span>
                </div>
                <div class="nnf-swatches" data-swatches></div>
                <div class="nnf-param">
                  <label>字号</label>
                  <span class="nnf-seg" data-fontseg style="justify-self:start">
                    <button data-fs="-1">A−</button><button data-fs="1">A+</button>
                  </span>
                  <span class="val" data-fontval></span>
                </div>
              </div>

              <div class="nnf-grouptitle">钓鱼</div>
              <div class="nnf-group">
                <div class="nnf-param">
                  <label>蓄力</label>
                  <input type="range" min="600" max="2400" step="10" data-f="chargeMs">
                  <span class="val" data-v="chargeMs"></span>
                </div>
                <div class="nnf-param">
                  <label>扬竿</label>
                  <input type="range" min="60" max="400" step="10" data-f="strikeDelayMs">
                  <span class="val" data-v="strikeDelayMs"></span>
                </div>
                <div class="nnf-param">
                  <label>等口</label>
                  <input type="number" min="30" max="600" step="10" data-f="waitTimeoutS">
                  <span class="val">秒</span>
                </div>
                <div class="nnf-param">
                  <label>最多竿</label>
                  <input type="number" min="0" max="9999" step="1" data-f="maxCasts">
                  <span class="val">0=不限</span>
                </div>
                <div class="nnf-param">
                  <label>收线</label>
                  <input type="range" min="10" max="70" step="1" data-f="tensionLow">
                  <span class="val" data-v="tensionLow"></span>
                </div>
                <div class="nnf-param">
                  <label>泄力</label>
                  <input type="range" min="55" max="95" step="1" data-f="tensionHigh">
                  <span class="val" data-v="tensionHigh"></span>
                </div>
              </div>

              <div class="nnf-grouptitle">行为</div>
              <div class="nnf-group">
                <div class="nnf-rowitem"><span class="k">自动瞄准鱼泡圈</span><input type="checkbox" class="nnf-sw" data-f="aimHotspot"></div>
                <div class="nnf-rowitem"><span class="k">自动调钓深</span><input type="checkbox" class="nnf-sw" data-f="autoDepth"></div>
                <div class="nnf-rowitem"><span class="k">自动控竿（A/D）</span><input type="checkbox" class="nnf-sw" data-f="steer"></div>
                <div class="nnf-rowitem"><span class="k">一直按住收线</span><input type="checkbox" class="nnf-sw" data-f="alwaysReel"></div>
                <div class="nnf-rowitem"><span class="k">鱼护满了自动出售</span><input type="checkbox" class="nnf-sw" data-f="autoSell"></div>
                <div class="nnf-rowitem"><span class="k">停了自动续钓（30s）</span><input type="checkbox" class="nnf-sw" data-f="autoResume"></div>
                <div class="nnf-rowitem"><span class="k">自动识别验证码</span><input type="checkbox" class="nnf-sw" data-f="autoCaptcha"></div>
              </div>

              <div class="nnf-grouptitle">面板</div>
              <div class="nnf-group">
                <div class="nnf-mini">
                  <button class="nnf-btn ghost" data-resetpos>回到左下角</button>
                  <button class="nnf-btn ghost" data-resetsize>默认尺寸</button>
                </div>
              </div>

              <div class="nnf-grouptitle">诊断</div>
              <div class="nnf-group">
                <div class="nnf-rowitem"><span class="k">功能自检</span><span class="v" data-check>未运行</span></div>
                <div class="nnf-mini">
                  <button class="nnf-btn ghost" data-selfcheck>运行自检</button>
                </div>
                <div class="nnf-rowitem"><span class="k">钓鱼请求</span><span class="v" data-net2>—</span></div>
                <div class="nnf-rowitem"><span class="k">429 次数</span><span class="v" data-err429>0</span></div>
                <div class="nnf-rowitem"><span class="k">验证码</span><span class="v" data-cap>还没遇到</span></div>
                <div class="nnf-rowitem"><span class="k">手机同步</span><span class="v" data-sync>未同步</span></div>
                <div class="nnf-mini">
                  <button class="nnf-btn ghost" data-diag>查待确认订单</button>
                  <button class="nnf-btn ghost" data-clearorder>清掉</button>
                </div>
              </div>
            </section>

          </div>
        </div>
      </div>
      <div class="nnf-rs n" data-rs="n"></div>
      <div class="nnf-rs s" data-rs="s"></div>
      <div class="nnf-rs w" data-rs="w"></div>
      <div class="nnf-rs e" data-rs="e"></div>
      <div class="nnf-rs nw" data-rs="nw"></div>
      <div class="nnf-rs ne" data-rs="ne"></div>
      <div class="nnf-rs sw" data-rs="sw"></div>
      <div class="nnf-rs se" data-rs="se"></div>
      <div class="nnf-grip"></div>
  `;
    document.body.appendChild(panel);

    refs = {
      dot: panel.querySelector('[data-dot]'),
      body: panel.querySelector('.nnf-main'),
      phase: panel.querySelector('[data-phase]'),
      tension: panel.querySelector('[data-tension]'),
      clock: panel.querySelector('[data-clock]'),
      casts: panel.querySelector('[data-casts]'),
      landed: panel.querySelector('[data-landed]'),
      lost: panel.querySelector('[data-lost]'),
      gold: panel.querySelector('[data-gold]'),
      lastfish: panel.querySelector('[data-lastfish]'),
      net: panel.querySelector('[data-net]'),
      top: panel.querySelector('[data-top]'),
      recent: panel.querySelector('[data-recent]'),
      species: panel.querySelector('[data-species]'),
      log: panel.querySelector('[data-log]'),
      total: panel.querySelector('[data-total]'),
      ratio: panel.querySelector('[data-ratio]'),
      best: panel.querySelector('[data-best]'),
      net2: panel.querySelector('[data-net2]'),
      err429: panel.querySelector('[data-err429]'),
      cap: panel.querySelector('[data-cap]'),
      sync: panel.querySelector('[data-sync]'),
      check: panel.querySelector('[data-check]'),
      fold: panel.querySelector('[data-fold]'),
    };

    panel.querySelector('[data-start]').addEventListener('click', start);
    panel.querySelector('[data-stop]').addEventListener('click', () => pause('手动'));
    panel.querySelector('[data-fold]').addEventListener('click', togglePanel);
    panel.querySelector('[data-reset]').addEventListener('click', resetAll);

    for (const b of panel.querySelectorAll('[data-page]')) {
      b.addEventListener('click', () => showPage(b.dataset.page, true));
    }
    const gseg = panel.querySelector('[data-groupseg]');
    if (gseg) for (const b of gseg.querySelectorAll('[data-group]')) b.addEventListener('click', () => setGroup(b.dataset.group));
    const tseg = panel.querySelector('[data-themeseg]');
    if (tseg) for (const b of tseg.querySelectorAll('[data-theme]')) b.addEventListener('click', () => setTheme(b.dataset.theme));
    const fseg = panel.querySelector('[data-fontseg]');
    if (fseg) for (const b of fseg.querySelectorAll('[data-fs]')) {
      b.addEventListener('click', () => {
        setFont((cfg.fontScale || 1) + Number(b.dataset.fs) * 0.05);
        syncFontVal();
      });
    }
    const bind = (sel, fn) => {
      const el = panel.querySelector(sel);
      if (el) el.addEventListener('click', fn);
    };
    bind('[data-resetpos]', () => { resetPanelPos(); note('面板已回到左下角'); });
    bind('[data-resetsize]', () => { resetSize(); note('面板已回默认尺寸'); });
    bind('[data-selfcheck]', () => selfCheck());
    bind('[data-diag]', () => scanOrders());
    bind('[data-clearorder]', () => clearOrders());
    panel.addEventListener(
      'wheel',
      (e) => {
        // Ctrl+滚轮 = 调字号（不是缩放面板，面板尺寸靠拖边框）
        if (!e.ctrlKey) return;
        e.preventDefault();
        setFont(cfg.fontScale + (e.deltaY > 0 ? -0.05 : 0.05));
      },
      { passive: false },
    );
    panel.querySelector('[data-keepnet]').addEventListener('click', () => {
      fire('KeyY', 'keydown');
      fire('KeyY', 'keyup');
    });
    panel.querySelector('[data-sell]').addEventListener('click', () => runSellAll('手动'));

    for (const el of panel.querySelectorAll('[data-f]')) {
      const key = el.dataset.f;
      const isCheck = el.type === 'checkbox';
      const isNum = el.type === 'number';
      if (isCheck) el.checked = !!cfg[key];
      else if (isNum) el.value = String(cfg[key]);
      else el.value = String(Math.round(cfg[key] * (key.startsWith('tension') ? 100 : 1)));
      const show = () => {
        const v = panel.querySelector(`[data-v="${key}"]`);
        if (!v) return;
        if (key.startsWith('tension')) {
          v.textContent = Math.round(cfg[key] * 100) + '%';
        } else {
          v.textContent = String(Math.round(cfg[key]));
        }
        if (key === 'chargeMs') {
          // 到 1500 就封顶了，绿色表示满力，别让人以为还没到头
          const full = cfg[key] >= FULL_CHARGE_MS;
          v.style.color = full ? '#3ee6a8' : '#7fa79e';
          v.title = full ? '满力（游戏 1.5s 封顶，且封顶后不回退）' : `约 ${Math.round((cfg[key] / FULL_CHARGE_MS) * 100)}% 力`;
        }
      };
      show();
      el.addEventListener('input', () => {
        let v;
        if (isCheck) v = el.checked;
        else if (isNum) {
          // 数字框是边打边生效的：清空到空串会被 Number("") 变成 0，
          // 而「等口 0 秒」意味着下一帧立刻扬竿 —— 编辑到一半就把这一竿掐了。
          // 所以空串直接忽略，并且按 input 自己的 min/max 夹一下。
          const raw = String(el.value).trim();
          if (raw === '') return;
          v = Number(raw);
          if (!Number.isFinite(v)) return;
          const lo = Number(el.min);
          const hi = Number(el.max);
          if (Number.isFinite(lo)) v = Math.max(lo, v);
          if (Number.isFinite(hi)) v = Math.min(hi, v);
        } else v = Number(el.value) / (key.startsWith('tension') ? 100 : 1);
        cfg[key] = v;
        show();
        saveCfg();
      });
      // 失焦/回车时把框里的值对齐到真正生效的值（输入过程中不打断打字）
      el.addEventListener('change', () => {
        if (isNum && String(el.value) !== String(cfg[key])) el.value = String(cfg[key]);
      });
    }

    // 老配置：根据当前强调色判断它属于哪一组
    if (!cfg.colorGroup || !cfg.accentCool || !cfg.accentWarm) {
      const a = String(cfg.accent || '').toLowerCase();
      cfg.accentCool = cfg.accentCool || '#2E6E6E';
      cfg.accentWarm = cfg.accentWarm || '#D4B896';
      const isWarm = GROUPS.warm.colors.some((c) => c[1].toLowerCase() === a);
      cfg.colorGroup = cfg.colorGroup || (isWarm ? 'warm' : 'cool');
      if (ALL_HEX.includes(a)) cfg[isWarm ? 'accentWarm' : 'accentCool'] = cfg.accent;
      else cfg.accent = cfg[cfg.colorGroup === 'warm' ? 'accentWarm' : 'accentCool'];
      saveCfg();
    }

    applyPanelPos();
    applySize();
    applyFont();
    applyTheme();
    renderSwatches();
    syncFontVal();
    initDrag();
    initResize();
    renderStatus();
    renderLog();
    renderTop();
    renderRecent();
    renderSpecies();
    showPage(cfg.page || 'home', false);
  }

  let heightBeforeFold = '';

  // 真正的「收起」：只留标题栏，高度跟着收到 header 那么高；
  // 展开时把原来的高度还原（原本是自适应的话就还原成自适应）
  function togglePanel() {
    if (!panel) return;
    folded = !folded;
    if (folded) {
      heightBeforeFold = panel.style.height || (cfg.panelSize ? cfg.panelSize.h + 'px' : '');
      panel.style.width = Math.round(panel.getBoundingClientRect().width) + 'px';
      panel.style.height = 'auto';
    } else {
      panel.style.height = heightBeforeFold;
    }
    refs.body.classList.toggle('nnf-hide', folded);
    panel.classList.toggle('folded', folded);
    if (refs.fold) {
      refs.fold.textContent = folded ? '▸' : '—';
      refs.fold.title = folded ? '展开面板' : '收起面板';
    }
    clampPanelIntoView();
  }

  function renderLog() {
    if (!refs.log) return;
    const items = st.log.slice(0, 4);
    refs.log.innerHTML = items.map((l) => `<div>${l.replace(/[<>&]/g, '')}</div>`).join('') || '<div>等待启动…</div>';
  }

  function fmtClock(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    return (h ? h + ':' : '') + String(m).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
  }

  // 只在内容真的变了才写 DOM —— tick 每 55ms 调一次 renderStatus，
  // 无脑赋值会让浏览器一直重排
  const setText = (el, v) => {
    if (!el) return;
    const s = String(v);
    if (el.textContent !== s) el.textContent = s;
  };
  const setClass = (el, c) => {
    if (el && el.className !== c) el.className = c;
  };

  function renderStatus() {
    if (!panel || !refs.phase) return;
    // 优先用游戏自己写的相位标题（准备抛竿 / 静候鱼讯 / 控竿搏鱼…），
    // 这样面板上的字和屏幕上的字永远对得上
    const cn = !st.inSpot
      ? '不在钓点'
      : st.phase === 'offspot'
        ? '不在钓点'
        : st.title || PHASE_CN[st.phase] || st.phase;
    setText(refs.phase, cn);
    refs.phase.style.color = st.running ? '#9ff3e0' : '#7f8f8b';
    setClass(refs.dot, 'nnf-dot' + (st.running ? ' on' : st.inSpot ? '' : ' warn'));
    const parts = [];
    if (Number.isFinite(st.tension)) parts.push(`张力 ${Math.round(st.tension * 100)}%`);
    if (Number.isFinite(st.stamina)) parts.push(`体力 ${Math.round(st.stamina * 100)}%`);
    if (st.phase === 'fight') {
      parts.push(`控竿 ${st.steerKey === 'KeyA' ? '←' : st.steerKey === 'KeyD' ? '→' : '—'}`);
    }
    // 停了就把原因写在明面上，省得去翻日志
    if (!st.running && st.stopReason) {
      parts.length = 0;
      parts.push('已停止：' + st.stopReason);
    }
    setText(refs.tension, parts.join(' · '));
    setText(refs.clock, st.running ? fmtClock(now() - st.startedAt) : st.inSpot ? '待命' : '');
    setText(refs.casts, st.casts);
    setText(refs.landed, st.landed);
    setText(refs.lost, st.lost);
    setText(refs.gold, st.gold >= 1000 ? (st.gold / 1000).toFixed(1) + 'k' : st.gold);
    if (refs.lastfish) {
      const f = st.lastFish;
      setText(
        refs.lastfish,
        f
          ? `上次 ${'★'.repeat(Math.max(0, Math.min(5, f.grade || 0)))} ${f.name} ${f.kg.toFixed(2)}kg` +
            (Number.isFinite(f.value) ? ` · ${f.value}🪙` : '') +
            (st.best ? `　最大 ${st.best.toFixed(2)}kg` : '')
          : '还没上鱼',
      );
    }
    if (refs.net) {
      const hot = net.rps >= 8 || net.e429 > 0;
      setText(refs.net, `钓鱼请求 ${net.rps}/s${net.e429 ? ` · 429×${net.e429}` : ''}`);
      setClass(refs.net, 'nnf-net' + (hot ? ' hot' : ''));
      refs.net.title =
        net.rps >= 8
          ? '比正常高一倍：可能有两个客户端在同时钓同一个号'
          : '正常一场搏鱼游戏自己约 4~5 次/秒';
    }
    // 收益页 / 设置页的附属数据
    setText(refs.total, st.gold + ' 🪙');
    setText(refs.ratio, st.landed + ' / ' + st.casts);
    setText(refs.best, st.best ? st.best.toFixed(2) + ' kg' : '—');
    setText(refs.net2, net.rps + '/s · 共 ' + net.total);
    setText(refs.err429, net.err429);
    if (refs.cap) {
      setText(
        refs.cap,
        captchaStats.solved || captchaStats.failed
          ? `${captchaStats.solved} 过 / ${captchaStats.failed} 失败` +
            (captchaStats.reload ? ` / ${captchaStats.reload} 换题` : '')
          : '还没遇到',
      );
    }
    if (refs.sync) {
      const s = syncState;
      setText(
        refs.sync,
        !cfg.syncUrl
          ? '未开启'
          : s.ok === null
            ? '未同步'
            : (s.ok ? '已同步 ' : '失败 ') + bjParts(s.at).h + ':' + bjParts(s.at).mi,
      );
    }
  }

  // ───────────────────────── 功能自检 ─────────────────────────

  /**
   * 一键检查「面板这套东西在当前页面上能不能用」。
   * 只读 + 派发一个无害按键（F24），不会碰到钓鱼状态。
   */
  function selfCheck() {
    const rows = [];
    // skip=true 的项不参与通过率（只在特定瞬间才存在的元素）
    const add = (name, pass, detail, skip) => rows.push({ name, pass: !!pass, skip: !!skip, detail: detail || '' });
    const root = document.getElementById('fishing-ui');

    let ls = false;
    try {
      localStorage.setItem('__nnf_probe', '1');
      ls = localStorage.getItem('__nnf_probe') === '1';
      localStorage.removeItem('__nnf_probe');
    } catch {}
    add('本地存储', ls, ls ? '' : 'localStorage 不可用，收益榜/配置存不住');

    add('钓鱼界面 #fishing-ui', !!root, root ? '' : '还没入座，或者游戏版本变了');

    // 下面这几项只有「人站在钓点、界面是实时视图」时才存在；
    // 不满足时算「跳过」，不算失败 —— 否则一去鱼护界面看就一片红
    const live = root && root.querySelector('.fish-live');
    const seated = !!(root && !root.hidden && live);
    if (seated) {
      const ph = live.dataset.phase || '';
      add('相位元素 .fish-live[data-phase]', !!ph, 'phase=' + (ph || '空'));
      add('相位标题 .fish-phase strong', !!root.querySelector('.fish-phase strong'));

      // 张力/方向在游戏模板里跟「有鱼线在水里」是同一个条件块：
      // 待抛竿（ready）时压根不渲染，所以那时候算跳过，不算失败
      // 只有搏鱼那一阶段才会同时出现张力表和方向提示（游戏模板里的条件块），
      // 其余阶段（待抛竿 / 等口 / 试口 / 黑漂）算跳过，别误判成坏了
      const inFight = ph === 'fight';
      add('张力读数 [data-tension-label]', !!root.querySelector('[data-tension-label]'),
        inFight ? '搏鱼时应该有，这里没有就真有问题' : '只有搏鱼时才渲染，正常', !inFight);
      add('方向读数 [data-direction]', !!root.querySelector('[data-direction]'),
        inFight ? '搏鱼时应该有，这里没有就真有问题' : '只有搏鱼时才渲染，正常', !inFight);
    } else {
      add('钓点实时视图', false, root && root.hidden ? '现在不在钓点（或开着鱼护），这 4 项没法测' : '页面上没有钓鱼界面', true);
    }
    add('捕获卡 .fish-landed', !!(root && root.querySelector('.fish-landed')), '只在刚入护那一瞬间存在，平时没有是正常的', true);

    let keyOk = false;
    try {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'F24', bubbles: true }));
      keyOk = true;
    } catch {}
    add('按键派发', keyOk, keyOk ? '' : '浏览器拒绝合成事件');

    add('请求计数钩子', !!window.__nnFishFetch, '没装上的话诊断里请求数会一直是 0');
    add('面板节点', !!panel && !!panel.querySelector('[data-pane="home"]'));
    add('验证框识别', true, 'dialog.fish-check 出现会自动 OCR 填码，认不准才停手让人输', true);

    const counted = rows.filter((r) => !r.skip);
    const skipped = rows.length - counted.length;
    const pass = counted.filter((r) => r.pass).length;
    const bad = counted.filter((r) => !r.pass);
    const fail = bad.length;

    if (refs && refs.check) {
      refs.check.textContent =
        `${pass}/${counted.length} 通过` +
        (fail ? ' · 失败：' + bad.map((r) => r.name.split(' ')[0]).join('、') : '') +
        (skipped ? `（跳过 ${skipped}）` : '');
      refs.check.style.color = fail ? '#D4544C' : 'var(--accent-text)';
    }
    try {
      console.table(rows);
    } catch {}
    for (const r of bad) note('自检失败：' + r.name + (r.detail ? '（' + r.detail + '）' : ''));
    note(`自检完成：${pass}/${rows.length} 通过` + (fail ? `，${fail} 项有问题` : '，全部正常'));
    return { rows, pass, fail };
  }
  // ───────────────────────── 409 排查用 ─────────────────────────

  /**
   * 游戏每发一条钓鱼命令，都会先在 localStorage 里压一条
   * 
anning-progression-v1:<账号>:fishing-order`，服务端确认（200/400/409）后才删。
   * 这条记录卡住不删，后面每条命令都会被「上一项钓鱼操作尚未结清」挡住，
   * 表现就是一直 409 或者干脆不动。
   */
  function orderKeys() {
    const out = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && /:fishing-order$/.test(k)) out.push(k);
      }
    } catch {}
    return out;
  }

  function scanOrders() {
    const rows = orderKeys().map((k) => {
      let v = null;
      try {
        v = JSON.parse(localStorage.getItem(k) || 'null');
      } catch {
        v = localStorage.getItem(k);
      }
      return { key: k, value: v };
    });
    console.log(`[fish] 待确认的钓鱼操作：${rows.length} 条`, rows);
    if (!rows.length) console.log('[fish] 没有残留记录 —— 409 不是本地卡住造成的，多半是 revision 落后或多客户端');
    return rows;
  }

  function clearOrders() {
    const keys = orderKeys();
    for (const k of keys) {
      try {
        localStorage.removeItem(k);
      } catch {}
    }
    console.log(`[fish] 已清掉 ${keys.length} 条待确认记录，刷新页面后重试`);
    return keys.length;
  }

  // ───────────────────────── 启动 ─────────────────────────

  const api = {
    version: VERSION,
    start,
    stop: () => pause('手动'),
    toggle,
    sellAll: () => runSellAll('手动'),
    captcha: () => solveCaptcha(),
    sync: () => doSync(),
    logs: (n = 20) => st.log.slice(0, n),
    get captchaStats() {
      return { ...captchaStats };
    },
    diag: scanOrders,
    selfCheck,
    clearOrder: clearOrders,
    reset: resetAll,
    get top() {
      return topFish.map((f) => ({ ...f }));
    },
    get recent() {
      return recentFish.map((f) => ({ ...f }));
    },
    get species() {
      return JSON.parse(JSON.stringify(species));
    },
    clearTop() {
      topFish = [];
      try {
        localStorage.removeItem(TOP_KEY);
      } catch {}
      renderTop();
      return 0;
    },
    setSize,
    resetSize,
    setFont,
    resetFont() {
      return setFont(1);
    },
    show() {
      if (panel) {
        panel.style.display = '';
        if (refs.body) refs.body.classList.remove('nnf-hide');
        applyPanelPos();
      }
    },
    hide: () => panel && (panel.style.display = 'none'),
    resetPanel: () => {
      resetPanelPos();
      if (panel) panel.style.display = '';
      return cfg.panelPos;
    },
    get state() {
      return { ...st, log: undefined };
    },
    get net() {
      return { ...net };
    },
    get config() {
      return { ...cfg };
    },
    setConfig(patch) {
      cfg = { ...cfg, ...patch };
      sanitizeCfg(); // 走一遍 clamp，别让 NaN / 越界值从控制台塞进来
      saveCfg();
    },
    help() {
      console.log(
        [
          'nnFish.start()      启动挂机',
          'nnFish.stop()       停止',
          'nnFish.toggle()     开关',
          'nnFish.state        当前状态（相位 / 计数）',
          'nnFish.setConfig({chargeMs:1000})  改参数',
          'nnFish.resetPanel() 面板回到左下角（也可双击标题栏）',
          'nnFish.sellAll()   打开鱼护 → 整护出售 → 关掉',
          'nnFish.captcha()   遇到「在场确认」时手动触发一次验证码识别',
          'nnFish.diag()      排查 409：看有没有卡住的「待确认操作」',
          'nnFish.logs()      最近 20 条日志（看服务端到底说了什么）',
          'nnFish.top          收益前 10 条历史（本地存的）',
          'nnFish.reset()      全部清零：计数 + 收益前 10（面板标题栏 ⟳ 同效）',
          'nnFish.clearTop()   清空这个榜',
          'nnFish.setSize(360, 520)  面板尺寸（也可以直接拖边框）',
          'nnFish.setFont(1.15)  字号倍率 0.85~1.35（Ctrl+滚轮也行）',
          'nnFish.resetSize()  面板回到默认大小',
          'nnFish.clearOrder() 清掉卡住的记录（然后刷新页面）',
          '拖标题栏可以挪面板，位置会记住',
          '面板快捷键 F6',
        ].join('\n'),
      );
    },
  };
  window.nnFish = api;
  window.__nnFish = api;

  function boot() {
    if (!document.body) {
      setTimeout(boot, 200);
      return;
    }
    mount();
    instrumentFetch();
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) onWindowBlur();
    });
    setInterval(tick, 55);
    setInterval(renderStatus, 400);
    setInterval(() => {
      net.rps = net.n;
      net.n = 0;
    }, 1000);
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.code === 'F6' && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          if (!panel) return;
          panel.style.display = panel.style.display === 'none' ? '' : 'none';
        }
      },
      true,
    );
    console.log('[fish] 自动钓鱼已注入 · F6 开关面板 · nnFish.help()');
    note('脚本就绪，走到江边钓点按 E 入座，再点「启动」');
    // 老记录也推一次，手机上能先看到历史
    setTimeout(() => queueSync(0), 1500);
  }

  boot();
})();
