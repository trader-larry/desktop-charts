// Range breakout scanner: finds symbols whose daily close has broken out above a multi-day range.
// The range is the run of daily bars before the breakout bar whose closes (or highs/lows) stay inside a
// band no taller than "Max range height". It needs at least "Min days in range" bars. A breakout is a
// daily close above the top of that band.
import { $, el, fmtPrice, fmtVol, uid, hydrateIcons } from './util.js';

export const SCAN_DEFAULTS = {
  minBars: 5,        // min days in the range
  maxBars: 60,       // the range is looked for up to this many days back
  maxPct: 10,        // max range height, % of the range bottom
  basis: 'close',    // 'close': closing prices set the range; 'hl': highs and lows
  topGap: 2,         // the range top must be set at least this many bars before the breakout bar (1 = off)
  recent: 5,         // show breakouts from the last N daily bars (1 = only the latest bar)
  minBreakPct: 0,    // the breakout close must be at least this % above the range top
  maxAbovePct: 0,    // skip symbols now more than this % above the range top (0 = off)
  nearPct: 0,        // also list symbols closing within this % below the range top (0 = off)
  minPrice: 5,
  minAvgVol: 0,      // average daily volume (20 days), shares
  minRelVol: 0,      // breakout bar volume / 20-day average (0 = off)
  drawBox: true,     // draw the range on the chart when a result is opened
};

const val = (b, basis, side) => (basis === 'hl' ? (side === 'hi' ? b.high : b.low) : b.close);

// The range made by bars[..end] (end included), going back while it fits the band.
export function findRange(bars, end, o) {
  if (end < 0) return null;
  let hi = -Infinity, lo = Infinity, hiIdx = end, start = end;
  for (let j = end; j >= 0 && end - j < o.maxBars; j--) {
    const h = val(bars[j], o.basis, 'hi'), l = val(bars[j], o.basis, 'lo');
    const nh = Math.max(hi, h), nl = Math.min(lo, l);
    if (!(nl > 0) || (nh - nl) / nl * 100 > o.maxPct) break;
    if (h >= hi) hiIdx = j; // ties: the earlier bar sets the top
    hi = nh; lo = nl; start = j;
  }
  const len = end - start + 1;
  if (len < o.minBars || hi === -Infinity) return null;
  return { start, end, hi, lo, hiIdx, len, pct: (hi - lo) / lo * 100 };
}

const avgVol = (bars, end, n = 20) => {
  let s = 0, c = 0;
  for (let j = end; j >= 0 && c < n; j--, c++) s += bars[j].volume || 0;
  return c ? s / c : 0;
};

// One symbol. live: the newest bar is today's and the session is still open.
export function scanBars(bars, opts = {}, live = false) {
  const o = { ...SCAN_DEFAULTS, ...opts };
  const n = bars.length;
  if (n < o.minBars + 2) return null;
  const last = bars[n - 1];
  const av = avgVol(bars, n - 2);
  if (last.close < o.minPrice || av < o.minAvgVol) return null;
  const base = { close: last.close, avgVol: av, lastTime: last.time };
  for (let k = 0; k < Math.max(1, o.recent); k++) {
    const i = n - 1 - k; if (i < 1) break;
    const R = findRange(bars, i - 1, o); if (!R) continue;
    const b = bars[i];
    if (i - R.hiIdx < o.topGap) continue;
    if (!(b.close > R.hi * (1 + o.minBreakPct / 100))) continue;
    if (!(last.close > R.hi)) continue; // fell back into the range since
    const above = (last.close - R.hi) / R.hi * 100;
    if (o.maxAbovePct > 0 && above > o.maxAbovePct) continue;
    const a = avgVol(bars, i - 1); const relVol = a ? (b.volume || 0) / a : 0;
    if (o.minRelVol > 0 && relVol < o.minRelVol) continue;
    return { ...base, status: k === 0 ? (live ? 'live' : 'breakout') : 'recent', ago: k, hi: R.hi, lo: R.lo, pct: R.pct, days: R.len,
      dist: above, relVol, startTime: bars[R.start].time, endTime: bars[R.end].time, breakTime: b.time };
  }
  if (o.nearPct > 0) {
    const R = findRange(bars, n - 2, o);
    if (R && last.close <= R.hi && last.close >= R.lo && n - 1 - R.hiIdx >= o.topGap) {
      const dist = (last.close - R.hi) / R.hi * 100;
      if (-dist <= o.nearPct) {
        const relVol = av ? (last.volume || 0) / av : 0;
        if (!(o.minRelVol > 0 && relVol < o.minRelVol)) {
          return { ...base, status: 'near', ago: 0, hi: R.hi, lo: R.lo, pct: R.pct, days: R.len, dist, relVol,
            startTime: bars[R.start].time, endTime: bars[R.end].time, breakTime: null };
        }
      }
    }
  }
  return null;
}

// Is a daily bar today's, with the New York session still open? Yahoo stamps daily bars at noon UTC of
// their date, tastytrade near the start of the session (a futures day starts the evening before), so the
// date is read 6 hours after the bar's time.
const nyFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function sessionOpenBar(t) {
  const p = Object.fromEntries(nyFmt.formatToParts(new Date()).map((x) => [x.type, x.value]));
  const today = `${p.year}-${p.month}-${p.day}`;
  const barDay = new Date((t + 6 * 3600) * 1000).toISOString().slice(0, 10);
  const min = Number(p.hour) * 60 + Number(p.minute);
  return barDay === today && min < 16 * 60;
}

// tastytrade: the same DXLink daily candles the charts use (real-time, today's bar included). A short
// history is asked for, and each subscription is dropped as soon as its bars arrive.
export async function tastyBars(feed, syms, dailyTf, onProgress = () => {}) {
  const tf = { ...dailyTf, lookbackDays: 220 };
  const out = new Map(); const errs = {}; let done = 0;
  const one = async (s) => {
    try {
      const i = await feed.resolve(s); const info = { ...i, kind: i.kind || 'equity' };
      const bars = await new Promise((ok) => {
        let unsub = null, fin = false;
        const end = (arr) => { if (fin) return; fin = true; clearTimeout(t); unsub?.(); ok(arr); };
        const t = setTimeout(() => end([]), 15000);
        unsub = feed.subscribeChart(info, tf, { rth: false }, (arr, kind) => { if (kind === 'reset' || kind === 'nodata') end(arr); });
        if (fin) unsub();
      });
      if (bars.length) out.set(s, bars.slice(-160)); else errs[s] = 'no daily bars from tastytrade';
    } catch (e) { errs[s] = e.message; }
    onProgress(++done, syms.length);
  };
  const queue = syms.slice();
  await Promise.all(Array.from({ length: Math.min(8, queue.length) }, async () => { while (queue.length) await one(queue.shift()); }));
  return { out, errs, source: 'tastytrade' };
}

const STATUS = {
  live: ['Breaking out', 'Today\'s price is above the range top, but the day has not closed yet'],
  breakout: ['Breakout', 'The latest daily close is above the range top'],
  recent: ['Broke out', 'Closed above the range top in the last few days and is still above it'],
  near: ['Near top', 'Closing just under the range top'],
};
const STATUS_ORDER = { breakout: 0, live: 1, recent: 2, near: 3 };
const COLS = [
  ['symbol', 'Symbol'], ['status', 'Status'], ['close', 'Close'], ['hi', 'Range top'], ['lo', 'Range bottom'],
  ['pct', 'Range %'], ['days', 'Days'], ['dist', 'From top'], ['relVol', 'Rel vol'], ['avgVol', 'Avg vol'],
];
const fmtDate = (t) => new Date(t * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

// ===================== the panel =====================
// ctx: { S, save, getActive, getFeed, symState, tfById, toast, addWatchlist(name, syms), reloadDrawings() }
export function initScanner(ctx) {
  const { S } = ctx;
  S.scan = { open: false, h: 280, source: 'wl:' + S.wlName, custom: '', sort: { key: 'status', dir: 1 }, ...(S.scan || {}) };
  S.scan.opts = { ...SCAN_DEFAULTS, ...(S.scan.opts || {}) };
  S.scan.auto = { on: false, source: S.scan.source, times: '3:45 PM, 4:05 PM', ran: {}, told: {}, ...(S.scan.auto || {}) };
  let results = [], errors = {}, running = 0, ttLists = null, lastSource = '', lastAt = null, lastAuto = '';

  const wrap = $('#chartWrap');
  const panel = el('section', { id: 'scanPanel', class: 'hidden' });
  panel.innerHTML = `
    <div class="sc-grip" title="Drag to resize"></div>
    <div class="sc-head">
      <b>Range breakout scanner</b>
      <select id="scSource" title="Symbols to scan"></select>
      <input id="scCustom" class="hidden" placeholder="Symbols: AAPL, MSFT NVDA…" spellcheck="false" autocomplete="off" />
      <button class="btn primary" id="scRun">Scan</button>
      <button class="tb-btn" id="scSetBtn" title="Scanner settings"><span class="ic small" data-icon="settings"></span>Settings</button>
      <span id="scMsg" class="muted"></span>
      <span id="scAutoNote" class="sc-auto" title="Change in Settings"></span>
      <span class="spacer"></span>
      <button class="tb-btn" id="scClear" title="Clear the results and remove the range boxes the scanner drew on charts">Clear</button>
      <button class="tb-btn" id="scSave" title="Put the results in a watchlist called &quot;Breakouts&quot;">Save as watchlist</button>
      <button class="x" id="scClose" title="Close the scanner">×</button>
    </div>
    <form id="scSettings" class="sc-set hidden"></form>
    <div class="sc-table"><table><thead><tr></tr></thead><tbody></tbody></table>
      <div class="sc-empty muted"></div></div>`;
  wrap.append(panel); hydrateIcons(panel);
  const set = $('#scSettings');

  // ---- settings form ----
  const F = [
    ['minBars', 'Min days in range', 'number', 'At least this many daily bars must sit inside the range before the breakout'],
    ['maxPct', 'Max range height %', 'number', 'Range top vs bottom, as % of the bottom. Smaller = tighter ranges only'],
    ['basis', 'Range from', 'select', 'Closing prices (wicks may poke out) or the bar highs and lows'],
    ['topGap', 'Top set ≥ N bars before', 'number', 'Skips steady grinds up: the range top must be set at least this many bars before the breakout bar (1 = off)'],
    ['recent', 'Breakouts in last N days', 'number', '1 = only breakouts on the latest daily bar'],
    ['minBreakPct', 'Close above top by ≥ %', 'number', 'How far the breakout close must be above the range top (0 = any close above)'],
    ['maxAbovePct', 'Skip if > % above top', 'number', 'Leave out symbols that already ran this far above the range (0 = off)'],
    ['nearPct', 'Also show within % of top', 'number', 'Also list symbols closing just under the range top (0 = off)'],
    ['minPrice', 'Min price', 'number', ''],
    ['minAvgVol', 'Min avg volume', 'number', '20-day average daily volume, shares (0 = off)'],
    ['minRelVol', 'Min rel volume', 'number', 'Breakout bar volume vs its 20-day average, e.g. 1.5 (0 = off)'],
    ['drawBox', 'Draw range on chart', 'checkbox', 'Draw the range as a rectangle when you open a result (replaces the last one drawn by the scanner)'],
  ];
  function renderSettings() {
    set.innerHTML = '';
    for (const [k, lab, type, tip] of F) {
      const L = el('label', { title: tip, class: type === 'checkbox' ? 'row' : '' });
      let inp;
      if (type === 'select') {
        inp = el('select', {}, '<option value="close">Closes</option><option value="hl">Highs / lows</option>');
        inp.value = S.scan.opts[k];
      } else if (type === 'checkbox') {
        inp = el('input', { type: 'checkbox' }); inp.checked = !!S.scan.opts[k];
      } else {
        inp = el('input', { type: 'number', step: 'any', min: '0' }); inp.value = S.scan.opts[k];
      }
      inp.dataset.k = k;
      inp.addEventListener('change', () => {
        S.scan.opts[k] = type === 'checkbox' ? inp.checked : type === 'select' ? inp.value : Math.max(0, Number(inp.value) || 0);
        if (k === 'minBars' || k === 'recent' || k === 'topGap') S.scan.opts[k] = Math.max(1, Math.round(S.scan.opts[k]));
        ctx.save(); rescore();
      });
      if (type === 'checkbox') L.append(inp, lab); else L.append(lab, inp);
      set.append(L);
    }
    const reset = el('button', { type: 'button', class: 'btn' }, 'Reset to defaults');
    reset.addEventListener('click', () => { S.scan.opts = { ...SCAN_DEFAULTS }; ctx.save(); renderSettings(); rescore(); });
    set.append(reset);
    // auto-scan
    const A = S.scan.auto;
    const head = el('div', { class: 'sc-set-h' }, 'Auto-scan (weekdays, New York time, while the app is open)');
    const on = el('label', { class: 'row', title: 'Turn scheduled scans on or off' }); const onBox = el('input', { type: 'checkbox' }); onBox.checked = !!A.on;
    on.append(onBox, 'Auto-scan on');
    const srcL = el('label', { title: 'The list the scheduled scans use' }, 'List'); const srcSel = el('select', { id: 'scAutoSrc' }); srcL.append(srcSel);
    const tL = el('label', { title: 'One or more times, e.g. 3:45 PM, 4:05 PM (or 15:45, 16:05)' }, 'Times (ET)'); const tIn = el('input', { type: 'text', spellcheck: 'false' }); tIn.value = A.times; tL.append(tIn);
    const note = el('p', { class: 'muted sc-set-note' }, 'New breakouts on the latest daily bar pop up with the alert chime and a Windows notification (each symbol once per breakout day). The settings above apply.');
    onBox.addEventListener('change', () => { A.on = onBox.checked; if (A.on) { ctx.askNotify?.(); A.source ||= S.scan.source; } ctx.save(); renderAutoNote(); autoTick(); });
    srcSel.addEventListener('change', () => { A.source = srcSel.value; ctx.save(); renderAutoNote(); });
    tIn.addEventListener('change', () => { A.times = tIn.value; ctx.save(); renderAutoNote(); });
    set.append(head, on, srcL, tL, note);
    fillAutoSources();
  }
  function fillAutoSources() {
    const a = $('#scAutoSrc'), m = $('#scSource'); if (!a || !m) return;
    a.innerHTML = [...m.querySelectorAll('optgroup, option')].filter((o) => o.tagName === 'OPTGROUP' || !o.parentElement || o.parentElement.tagName !== 'OPTGROUP').map((o) => o.outerHTML).join('').replace(/<option value="custom">[^<]*<\/option>/, '');
    a.value = S.scan.auto.source;
    if (a.value !== S.scan.auto.source) { a.insertAdjacentHTML('beforeend', `<option value="${S.scan.auto.source.replace(/"/g, '&quot;')}">${srcLabel(S.scan.auto.source).replace(/</g, '&lt;')}</option>`); a.value = S.scan.auto.source; }
  }

  // ---- symbol sources ----
  async function loadTtLists() {
    if (ctx.getFeed()?.mode !== 'live') { ttLists = null; return; }
    try {
      const r = await fetch('/api/tt/watchlists'); const d = await r.json();
      ttLists = r.ok ? d : null;
    } catch { ttLists = null; }
  }
  function renderSources() {
    const s = $('#scSource'); const cur = S.scan.source;
    const opt = (v, t) => `<option value="${v.replace(/"/g, '&quot;')}">${t.replace(/</g, '&lt;')}</option>`;
    let h = '<optgroup label="Watchlists in this app">' + Object.keys(S.watchlists).sort((a, b) => a.localeCompare(b))
      .map((n) => opt('wl:' + n, `${n} (${(n === S.wlName ? S.watchlist : S.watchlists[n]).length})`)).join('') + '</optgroup>';
    if (ttLists?.mine?.length) h += '<optgroup label="tastytrade: my watchlists">' + ttLists.mine.map((w) => opt('tt:' + w.name, `${w.name}${w.count != null ? ` (${w.count})` : ''}`)).join('') + '</optgroup>';
    if (ttLists?.public?.length) h += '<optgroup label="tastytrade: ready-made lists">' + ttLists.public.map((w) => opt('ttp:' + w.name, `${w.name}${w.count ? ` (${w.count})` : ''}`)).join('') + '</optgroup>';
    h += opt('custom', 'Type symbols…');
    s.innerHTML = h;
    s.value = cur;
    if (s.value !== cur) { // the saved list is gone (or tastytrade is not connected now)
      if (/^ttp?:/.test(cur) && !ttLists) s.insertAdjacentHTML('beforeend', opt(cur, `${cur.replace(/^ttp?:/, '')} (tastytrade)`));
      else S.scan.source = 'wl:' + S.wlName;
      s.value = S.scan.source;
    }
    $('#scCustom').classList.toggle('hidden', s.value !== 'custom');
    fillAutoSources();
  }
  async function sourceSymbols(src = S.scan.source) {
    if (src.startsWith('wl:')) { const n = src.slice(3); return [...((n === S.wlName ? S.watchlist : S.watchlists[n]) || [])]; }
    if (src === 'custom') return [...new Set(S.scan.custom.toUpperCase().split(/[\s,;]+/).filter(Boolean))];
    const pub = src.startsWith('ttp:');
    const r = await fetch(`/api/tt/watchlist?name=${encodeURIComponent(src.slice(pub ? 4 : 3))}${pub ? '&public=1' : ''}`);
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || 'could not load the tastytrade watchlist');
    return d.symbols;
  }

  // ---- scanning ----
  let barsBySym = new Map();
  async function fetchBars(syms, onProgress) {
    const feed = ctx.getFeed();
    const out = new Map(); const errs = {};
    if (feed?.mode === 'demo') {
      const tf = ctx.tfById('D');
      for (const s of syms) { try { const info = await feed.resolve(s); out.set(s, feed.generate({ ...info, kind: info.kind || 'equity' }, tf, true).slice(-150)); } catch (e) { errs[s] = e.message; } }
      return { out, errs, source: 'demo data' };
    }
    if (feed?.mode === 'live' && feed.subscribeChart) return tastyBars(feed, syms, ctx.tfById('D'), onProgress);
    let source = '';
    for (let i = 0; i < syms.length; i += 30) {
      const chunk = syms.slice(i, i + 30);
      const r = await fetch('/api/scan/bars?symbols=' + encodeURIComponent(chunk.join(',')));
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      source = d.source;
      for (const [s, b] of Object.entries(d.bars || {})) out.set(s, b);
      Object.assign(errs, d.errors || {});
      onProgress(Math.min(syms.length, i + chunk.length), syms.length);
    }
    return { out, errs, source };
  }
  async function run(src = S.scan.source, auto = false) {
    const seq = ++running;
    const msg = $('#scMsg');
    msg.textContent = auto ? 'Auto-scan: loading symbols…' : 'Loading symbols…';
    let syms;
    try { syms = (await sourceSymbols(src)).filter((s) => !/\s/.test(s)); }
    catch (e) { if (seq === running) msg.textContent = e.message; return false; }
    if (!syms.length) { msg.textContent = 'That list has no symbols.'; results = []; renderTable(); return false; }
    msg.textContent = `Scanning ${syms.length} symbols…`;
    $('#scRun').disabled = true;
    try {
      const { out, errs, source } = await fetchBars(syms, (k, n) => { if (seq === running) msg.textContent = `Scanning… ${k} of ${n}`; });
      if (seq !== running) return false;
      barsBySym = out; errors = errs; lastSource = source; lastAt = new Date(); lastAuto = auto ? srcLabel(src) : '';
      rescore();
      return true;
    } catch (e) { if (seq === running) msg.textContent = `Scan failed: ${e.message}`; return false; }
    finally { if (seq === running) $('#scRun').disabled = false; }
  }

  // ---- auto-scan: scan one list at set New York times on weekdays, and announce new breakouts ----
  // Runs in the main window only (extra windows would announce the same breakouts again). A time is
  // caught up to 30 minutes late, e.g. when the app is opened at 3:50 PM for a 3:45 PM scan.
  const srcLabel = (src) => src.replace(/^(wl|ttp?):/, '').replace(/^custom$/, 'typed symbols');
  const parseTimes = (txt) => String(txt || '').split(/[,;]+/).map((t) => {
    const m = /^(\d{1,2}):?(\d{2})\s*(am|pm)?$/i.exec(t.trim()); if (!m) return null;
    let h = +m[1]; const mi = +m[2]; if (m[3]) { h %= 12; if (/pm/i.test(m[3])) h += 12; }
    return h < 24 && mi < 60 ? h * 60 + mi : null;
  }).filter((x) => x != null).sort((a, b) => a - b);
  const hhmm = (m) => { const h = Math.floor(m / 60), mi = m % 60; return `${(h + 11) % 12 + 1}:${String(mi).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
  const nyNow = () => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map((x) => [x.type, x.value]));
    return { day: `${p.year}-${p.month}-${p.day}`, wk: !['Sat', 'Sun'].includes(p.weekday), min: +p.hour * 60 + +p.minute };
  };
  let autoBusy = false;
  async function autoTick() {
    const A = S.scan.auto; if (!A.on || autoBusy || !ctx.isMain) return;
    const now = nyNow(); if (!now.wk) return;
    const due = parseTimes(A.times).find((t) => now.min >= t && now.min < t + 30 && !A.ran[`${now.day} ${t}`]);
    if (due == null) return;
    A.ran = Object.fromEntries(Object.entries(A.ran).filter(([k]) => k.slice(0, 10) >= now.day)); A.ran[`${now.day} ${due}`] = 1; ctx.save();
    autoBusy = true;
    try {
      if (!(await run(A.source, true))) return;
      // new = broke out on the latest bar, not announced before for that bar
      const fresh = results.filter((r) => (r.status === 'breakout' || r.status === 'live') && A.told[r.symbol] !== r.breakTime);
      const cutoff = Date.now() / 1000 - 10 * 86400;
      A.told = Object.fromEntries(Object.entries(A.told).filter(([, t]) => t > cutoff));
      for (const r of fresh) A.told[r.symbol] = r.breakTime;
      ctx.save();
      $('#scMsg').textContent += ` · auto-scan ${hhmm(due)}: ${fresh.length} new`;
      if (fresh.length) {
        const syms = fresh.map((r) => r.symbol);
        const closed = fresh.every((r) => r.status === 'breakout');
        ctx.notify(`Auto-scan ${srcLabel(A.source)}: ${fresh.length} new breakout${fresh.length === 1 ? '' : 's'}`,
          `${syms.slice(0, 12).join(', ')}${syms.length > 12 ? ` +${syms.length - 12} more` : ''}${closed ? '' : ' (above the range top, the day has not closed yet)'}`,
          syms[0], () => show(true));
      }
    } finally { autoBusy = false; }
  }
  function renderAutoNote() {
    const A = S.scan.auto, t = parseTimes(A.times);
    const n = $('#scAutoNote'); if (!n) return;
    n.textContent = A.on ? (t.length ? `Auto-scan ${srcLabel(A.source)} at ${t.map(hhmm).join(', ')} ET` : 'Auto-scan on, but no valid times') : '';
    $('#scanBtn')?.classList.toggle('auto', !!A.on);
  }
  function rescore() {
    results = [];
    for (const [sym, bars] of barsBySym) {
      if (!bars?.length) continue;
      const live = sessionOpenBar(bars[bars.length - 1].time);
      const r = scanBars(bars, S.scan.opts, live);
      if (r) results.push({ symbol: sym, ...r });
    }
    if (lastAt) {
      const nErr = Object.keys(errors).length;
      $('#scMsg').textContent = `${results.length} of ${barsBySym.size} match · ${lastSource} · ${lastAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}${nErr ? ` · ${nErr} not found` : ''}`;
      $('#scMsg').title = nErr ? Object.entries(errors).map(([s, e]) => `${s}: ${e}`).join('\n') : '';
    }
    renderTable();
  }

  // ---- results table ----
  function sorted() {
    const { key, dir } = S.scan.sort;
    const v = (r) => (key === 'status' ? STATUS_ORDER[r.status] * 100 + r.ago : key === 'symbol' ? r.symbol : r[key]);
    return results.slice().sort((a, b) => {
      const x = v(a), y = v(b);
      const c = typeof x === 'string' ? x.localeCompare(y) : (x ?? -Infinity) - (y ?? -Infinity);
      return (c || b.relVol - a.relVol) * dir;
    });
  }
  function renderTable() {
    const head = panel.querySelector('thead tr'); head.innerHTML = '';
    for (const [k, lab] of COLS) {
      const on = S.scan.sort.key === k;
      const th = el('th', { class: on ? 'on' : '', title: 'Sort' }, `${lab}${on ? `<i>${S.scan.sort.dir > 0 ? '▲' : '▼'}</i>` : ''}`);
      th.addEventListener('click', () => {
        S.scan.sort = on ? { key: k, dir: -S.scan.sort.dir } : { key: k, dir: ['symbol', 'status'].includes(k) ? 1 : -1 };
        ctx.save(); renderTable();
      });
      head.append(th);
    }
    const body = panel.querySelector('tbody'); body.innerHTML = '';
    const act = ctx.getActive()?.info?.symbol;
    for (const r of sorted()) {
      const [lab, tip] = STATUS[r.status];
      const when = r.status === 'recent' ? ` · ${fmtDate(r.breakTime)}` : '';
      const tr = el('tr', { class: r.symbol === act ? 'cur' : '', title: `Range ${fmtDate(r.startTime)} – ${fmtDate(r.endTime)}${r.breakTime ? `, breakout ${fmtDate(r.breakTime)}` : ''}` });
      tr.innerHTML = `<td class="sym">${r.symbol}</td><td><span class="sc-st ${r.status}" title="${tip}">${lab}</span><span class="muted">${when}</span></td>
        <td>${fmtPrice(r.close)}</td><td>${fmtPrice(r.hi)}</td><td>${fmtPrice(r.lo)}</td><td>${r.pct.toFixed(1)}%</td><td>${r.days}</td>
        <td class="${r.dist >= 0 ? 'up' : 'down'}">${r.dist >= 0 ? '+' : ''}${r.dist.toFixed(1)}%</td>
        <td class="${r.relVol >= 1.5 ? 'up' : ''}">${r.relVol ? r.relVol.toFixed(2) + '×' : ''}</td><td>${r.avgVol ? fmtVol(r.avgVol) : ''}</td>`;
      tr.addEventListener('click', () => openResult(r));
      body.append(tr);
    }
    const empty = panel.querySelector('.sc-empty');
    empty.textContent = results.length ? '' : lastAt ? 'No breakouts in this list with these settings. Try a longer list, or loosen the settings (bigger max range height, more days to look back).' : 'Pick a list and press Scan. Daily bars only: a breakout is a daily close above a multi-day range.';
    $('#scSave').disabled = !results.length;
  }

  // ---- open a result on the active chart ----
  function openResult(r) {
    const p = ctx.getActive(); if (!p) return;
    if (S.scan.opts.drawBox) {
      const ss = ctx.symState(r.symbol);
      ss.drawings = ss.drawings.filter((d) => !d.scan);
      const end = r.breakTime || r.lastTime;
      ss.drawings.push({ id: uid(), type: 'rect', scan: true, pane: p.cfg.id, color: '#2962ff', width: 1,
        pts: [{ t: r.startTime - 43200, p: r.hi }, { t: end + 43200, p: r.lo }] });
      ctx.save();
    }
    if (p.tf.id !== 'D') p.setTimeframe('D');
    if (p.info.symbol !== r.symbol) p.loadSymbol(r.symbol);
    else p.drawings.load(p.myDrawings());
    setTimeout(renderTable, 50);
  }

  // ---- open / close / resize ----
  function show(open) {
    S.scan.open = open; ctx.save();
    panel.classList.toggle('hidden', !open);
    wrap.classList.toggle('scan-open', open);
    wrap.style.setProperty('--scan-h', `${S.scan.h}px`);
    $('#scanBtn')?.classList.toggle('on', open);
    if (open) { renderSources(); renderTable(); loadTtLists().then(renderSources); }
  }
  $('#scSource').addEventListener('change', (e) => { S.scan.source = e.target.value; ctx.save(); $('#scCustom').classList.toggle('hidden', e.target.value !== 'custom'); if (e.target.value === 'custom') $('#scCustom').focus(); });
  $('#scCustom').value = S.scan.custom;
  $('#scCustom').addEventListener('input', (e) => { S.scan.custom = e.target.value; ctx.save(); });
  $('#scCustom').addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') run(); });
  set.addEventListener('keydown', (e) => e.stopPropagation()); // typing a number must not open the symbol search
  $('#scRun').addEventListener('click', () => run());
  $('#scSetBtn').addEventListener('click', () => { set.classList.toggle('hidden'); $('#scSetBtn').classList.toggle('on', !set.classList.contains('hidden')); });
  $('#scClose').addEventListener('click', () => show(false));
  $('#scClear').addEventListener('click', () => {
    running++; results = []; barsBySym = new Map(); errors = {}; lastAt = null;
    $('#scMsg').textContent = ''; $('#scMsg').title = ''; $('#scRun').disabled = false;
    let n = 0;
    for (const ss of Object.values(ctx.S.perSymbol || {})) {
      const before = ss.drawings?.length || 0;
      if (before) { ss.drawings = ss.drawings.filter((d) => !d.scan); n += before - ss.drawings.length; }
    }
    if (n) { ctx.save(); ctx.reloadDrawings(); }
    renderTable();
  });
  $('#scSave').addEventListener('click', () => { const syms = sorted().map((r) => r.symbol); if (syms.length) ctx.addWatchlist('Breakouts', syms); renderSources(); });
  panel.querySelector('.sc-grip').addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const y0 = e.clientY, h0 = S.scan.h, max = wrap.clientHeight - 120;
    const move = (ev) => { S.scan.h = Math.max(140, Math.min(max, h0 + (y0 - ev.clientY))); wrap.style.setProperty('--scan-h', `${S.scan.h}px`); };
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); ctx.save(); };
    addEventListener('pointermove', move); addEventListener('pointerup', up);
  });
  renderSources(); renderSettings(); renderAutoNote();
  show(!!S.scan.open);
  if (ctx.isMain) {
    setInterval(autoTick, 20000); setTimeout(autoTick, 3000);
    // tastytrade lists for the auto-scan list menu, even with the panel closed
    if (S.scan.auto.on && /^ttp?:/.test(S.scan.auto.source)) loadTtLists().then(() => renderSources());
  }
  return { toggle: () => show(!S.scan.open), refreshSources: () => S.scan.open && renderSources(), highlight: () => S.scan.open && renderTable() };
}
