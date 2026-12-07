// Indicator registry. Each definition has params and create(ctx, params) -> handle.
// handle: { update(bars), destroy(), legend(time) -> [{ v, c }], prepare?() }
import { LineSeries, HistogramSeries, LineStyle } from '/vendor/lightweight-charts.mjs';
import { ProfilePrimitive, BandFillPrimitive, volumeProfile, tpoProfile } from './profile.js';
import { fmtPrice, fmtVol, niceStep, parts, ink, theme } from './util.js';

// ---------- math ----------
const src = (b, s) => (s === 'open' ? b.open : s === 'high' ? b.high : s === 'low' ? b.low : s === 'hl2' ? (b.high + b.low) / 2 : s === 'hlc3' ? (b.high + b.low + b.close) / 3 : s === 'ohlc4' ? (b.open + b.high + b.low + b.close) / 4 : b.close);
export function sma(vals, n) { const out = new Array(vals.length).fill(null); let s = 0; for (let i = 0; i < vals.length; i++) { s += vals[i]; if (i >= n) s -= vals[i - n]; if (i >= n - 1) out[i] = s / n; } return out; }
export function ema(vals, n) { const out = new Array(vals.length).fill(null); const k = 2 / (n + 1); let e = null, s = 0, c = 0; for (let i = 0; i < vals.length; i++) { const v = vals[i]; if (v == null) continue; if (e == null) { s += v; c++; if (c === n) { e = s / n; out[i] = e; } } else { e = v * k + e * (1 - k); out[i] = e; } } return out; }
function rma(vals, n) { const out = new Array(vals.length).fill(null); let r = null, s = 0; for (let i = 0; i < vals.length; i++) { if (r == null) { s += vals[i]; if (i === n - 1) { r = s / n; out[i] = r; } } else { r = (r * (n - 1) + vals[i]) / n; out[i] = r; } } return out; }
function stdev(vals, n, means) { return vals.map((_, i) => { if (means[i] == null) return null; let s = 0; for (let j = i - n + 1; j <= i; j++) s += (vals[j] - means[i]) ** 2; return Math.sqrt(s / n); }); }
export function sessions(bars, keyFn) {
  const out = []; let cur = null;
  bars.forEach((b, i) => { const k = keyFn(b.time); if (!cur || cur.key !== k) { cur = { key: k, from: i, to: i }; out.push(cur); } else cur.to = i; });
  return out;
}

// ---------- New York clock-time levels ----------
// "4:00 PM", "4pm", "16:00", "9:30 AM" -> minutes after midnight, or null if unreadable.
export function clockMinutes(str) {
  const m = String(str ?? '').trim().match(/^(\d{1,2})(?:[:.](\d{2}))?\s*([ap])\.?\s*m?\.?$|^(\d{1,2})(?:[:.](\d{2}))?$/i);
  if (!m) return null;
  let hr = +(m[1] ?? m[4]); const mi = +(m[2] ?? m[5] ?? 0);
  if (m[3]) { if (hr < 1 || hr > 12) return null; hr = (hr % 12) + (/p/i.test(m[3]) ? 12 : 0); }
  if (hr > 23 || mi > 59) return null;
  return hr * 60 + mi;
}
const etCache = new Map();
function etClock(t) {
  let v = etCache.get(t);
  if (!v) { const q = parts(t, 'America/New_York'); v = { d: `${q.year}-${q.month}-${q.day}`, m: +q.hour * 60 + +q.minute }; if (etCache.size > 60000) etCache.clear(); etCache.set(t, v); }
  return v;
}
// Finds, in New York time:
//  openIdx: on today's date (date of the last bar), the bar trading at openMin (or the first one soon after it).
//  midIdx:  the same for 12:00 AM (its open is the midnight open). -1 when there was no trading then.
export function timeLevels(bs, tfSec, openMin) {
  const n = bs.length, tfMin = tfSec / 60, today = etClock(bs[n - 1].time).d;
  const near = Math.max(tfMin, 60); // a bar starting more than an hour after the time doesn't count (no trading then)
  let openIdx = -1, midIdx = -1;
  let i = n - 1;
  for (; i >= 0; i--) {
    const c = etClock(bs[i].time); if (c.d !== today) break;
    if (c.m < near) midIdx = i;
    if (openMin != null && c.m + tfMin > openMin && c.m < openMin + near) openIdx = i;
  }
  return { openIdx, midIdx };
}
// The bar whose close is the price at pdcMin (New York), at the latest such time before bar `before`
// (today's open; bs.length while it hasn't printed yet). If the market closed earlier that day,
// it is that day's last bar.
export function closeAtIdx(bs, pdcMin, before) {
  for (let j = Math.min(before, bs.length - 1) - 1; j >= 0; j--) {
    const c = etClock(bs[j].time); if (c.m >= pdcMin) continue;
    const nx = etClock(bs[j + 1].time);
    if (nx.d !== c.d || nx.m >= pdcMin) return j;
  }
  return -1;
}

// Dark or light label text, whichever reads better on this background color.
function textOn(hex) {
  const m = /^#?([0-9a-f]{6})/i.exec(hex || ''); if (!m) return '#ffffff';
  const n = parseInt(m[1], 16), r = n >> 16, g = (n >> 8) & 255, b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? '#131722' : '#ffffff';
}

// ---------- helpers ----------
const lineOpts = (color, width = 1, extra = {}) => ({ color, lineWidth: width, priceLineVisible: false, lastValueVisible: true, crosshairMarkerVisible: false, ...extra });
function toLine(bars, vals) { const out = []; for (let i = 0; i < bars.length; i++) if (vals[i] != null && isFinite(vals[i])) out.push({ time: bars[i].time, value: vals[i] }); return out; }
function indexer(bars) { const m = new Map(); bars.forEach((b, i) => m.set(b.time, i)); return m; }
const fmt = (v) => fmtPrice(v);

// Near-white colours drawn dark on the light theme (see ink() in util.js).
function inked(o) {
  if (!o) return o;
  const out = { ...o };
  for (const k of ['color', 'lineColor', 'axisLabelColor']) if (k in out) out[k] = ink(out[k]);
  if (out.axisLabelColor !== o.axisLabelColor) out.axisLabelTextColor = textOn(out.axisLabelColor);
  return out;
}
function makeHandle(ctx) {
  const series = [];
  const prims = [];
  const lines = [];
  return {
    series, prims, lines,
    add(type, opts, pane = 0) { const s = ctx.chart.addSeries(type, inked(opts), pane); series.push(s); return s; },
    prim(p, s = ctx.main) { s.attachPrimitive(p); prims.push([s, p]); return p; },
    pline(opts) { const l = ctx.main.createPriceLine({ lineVisible: false, axisLabelVisible: true, price: 0, ...inked(opts) }); lines.push(l); return l; },
    destroy() {
      for (const [s, p] of prims) { try { s.detachPrimitive(p); } catch {} }
      for (const l of lines) { try { ctx.main.removePriceLine(l); } catch {} }
      for (const s of series) { try { ctx.chart.removeSeries(s); } catch {} }
    },
  };
}

// ---------- registry ----------
const SRC = { key: 'source', label: 'Source', type: 'select', options: ['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4'], def: 'close' };
const COLORS = { blue: '#2962ff', orange: '#ff9800', purple: '#ab47bc', teal: '#26a69a', red: '#ef5350', white: '#e0e3eb', yellow: '#f0b90b' };

// Expected Move horizons, in calendar days
const EM_HORIZON = { Nearest: Infinity, '1 week': 7, '2 weeks': 14, '1 month': 31, '2 months': 62, '3 months': 93, '6 months': 183, '9 months': 274, '1 year': 366, All: Infinity };

export const INDICATORS = {
  volume: {
    name: 'Volume', cat: 'Technicals', desc: 'Volume bars at the bottom of the price pane',
    params: [{ key: 'ma', label: 'MA length (0 = off)', type: 'int', def: 0, min: 0 }],
    create(ctx, p) {
      const h = makeHandle(ctx);
      const s = h.add(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
      ctx.chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 }, visible: false });
      const ma = p.ma > 0 ? h.add(LineSeries, lineOpts('#5d7bd6', 1, { priceScaleId: 'vol', lastValueVisible: false })) : null;
      let idx = new Map(), bars = [], maV = [];
      const col = (b) => (b.close >= b.open ? '#26a69a66' : '#ef535066');
      return {
        update(bs, kind, changed) {
          if (kind === 'update' && changed) { for (const b of changed) s.update({ time: b.time, value: b.volume, color: col(b) }); bars = bs; idx = indexer(bs); return; }
          bars = bs; idx = indexer(bs);
          s.setData(bs.map((b) => ({ time: b.time, value: b.volume, color: col(b) })));
          if (ma) { maV = sma(bs.map((b) => b.volume), p.ma); ma.setData(toLine(bs, maV)); }
        },
        legend(t) { const i = idx.get(t); return i == null ? [] : [{ v: fmtVol(bars[i].volume), c: bars[i].close >= bars[i].open ? '#26a69a' : '#ef5350' }]; },
        destroy: h.destroy,
      };
    },
  },

  sma: maDef('Moving Average Simple', 'SMA', (v, n) => sma(v, n), COLORS.blue),
  ema: maDef('Moving Average Exponential', 'EMA', (v, n) => ema(v, n), COLORS.orange),

  bb: {
    name: 'Bollinger Bands', short: 'BB', cat: 'Technicals', desc: 'SMA ± k standard deviations',
    params: [{ key: 'length', label: 'Length', type: 'int', def: 20, min: 2 }, { key: 'mult', label: 'StdDev', type: 'float', def: 2 }, SRC, { key: 'color', label: 'Color', type: 'color', def: '#2196f3' }],
    create(ctx, p) {
      const h = makeHandle(ctx);
      const mid = h.add(LineSeries, lineOpts(COLORS.orange, 1, { lastValueVisible: false }));
      const up = h.add(LineSeries, lineOpts(p.color, 1, { lastValueVisible: false }));
      const dn = h.add(LineSeries, lineOpts(p.color, 1, { lastValueVisible: false }));
      const fill = h.prim(new BandFillPrimitive(p.color + '14'));
      let idx = new Map(), m = [], u = [], d = [];
      return {
        update(bs) {
          const v = bs.map((b) => src(b, p.source)); m = sma(v, p.length); const sd = stdev(v, p.length, m);
          u = m.map((x, i) => (x == null ? null : x + p.mult * sd[i])); d = m.map((x, i) => (x == null ? null : x - p.mult * sd[i]));
          const U = toLine(bs, u), D = toLine(bs, d); mid.setData(toLine(bs, m)); up.setData(U); dn.setData(D); fill.setData(U, D); idx = indexer(bs);
        },
        legend(t) { const i = idx.get(t); return i == null || m[i] == null ? [] : [{ v: fmt(m[i]), c: COLORS.orange }, { v: fmt(u[i]), c: p.color }, { v: fmt(d[i]), c: p.color }]; },
        destroy: h.destroy,
      };
    },
  },

  vwap: {
    name: 'VWAP (session)', short: 'VWAP', cat: 'Technicals', desc: 'Volume-weighted average price, resets each session',
    params: [{ key: 'bands', label: 'Band multipliers (comma list, blank = none)', type: 'text', def: '' }, { key: 'color', label: 'Color', type: 'color', def: '#ab47bc' }],
    create(ctx, p) { return vwapLike(ctx, p, { session: true }); },
  },

  avwap: {
    name: 'Anchored VWAP', short: 'AVWAP', cat: 'Technicals', desc: 'VWAP from a chosen bar. Use the anchor tool in the left toolbar to place it.',
    params: [{ key: 'anchor', label: 'Anchor time', type: 'time', def: 0 }, { key: 'bands', label: 'Band multipliers (comma list, blank = none)', type: 'text', def: '1' },
      { key: 'color', label: 'Color', type: 'color', def: '#e0e3eb' }, { key: 'fill', label: 'Shade bands', type: 'bool', def: true }],
    create(ctx, p) { return vwapLike(ctx, p, { session: false }); },
  },

  levels: {
    name: 'Key levels (prev. session H/L/C, open)', short: 'Levels', cat: 'Technicals',
    desc: 'Previous session high and low, prior-day close and today\'s open at chosen New York times, plus an optional midnight open',
    params: [
      { key: 'pdc', label: 'PDC time (New York)', type: 'select', options: ['4:00 PM', '5:00 PM', '8:00 PM', 'Session close', 'Custom'], def: '4:00 PM' },
      { key: 'pdcCustom', label: 'Custom PDC time (e.g. 3:59 PM or 15:59)', type: 'text', def: '4:00 PM' },
      { key: 'open', label: 'Open time (New York)', type: 'select', options: ['9:30 AM', 'Session open', 'Custom'], def: '9:30 AM' },
      { key: 'openCustom', label: 'Custom open time (e.g. 8:00 AM or 08:00)', type: 'text', def: '9:30 AM' },
      { key: 'midnight', label: 'Show Midnight Open (12:00 AM New York)', type: 'bool', def: false },
      { key: 'cPdh', label: 'PDH color', type: 'color', def: '#ef5350' },
      { key: 'cPdl', label: 'PDL color', type: 'color', def: '#26a69a' },
      { key: 'cPdc', label: 'PDC color', type: 'color', def: '#42a5f5' },
      { key: 'cOpen', label: 'Open color', type: 'color', def: '#e0e3eb' },
      { key: 'cMid', label: 'Midnight Open color', type: 'color', def: '#ab47bc' },
      { key: 'style', label: 'Line style', type: 'select', options: ['Dashed', 'Dotted', 'Solid'], def: 'Dashed' },
      { key: 'width', label: 'Line thickness', type: 'int', def: 1, min: 1 },
    ],
    create(ctx, p) {
      const h = makeHandle(ctx);
      const lineStyle = p.style === 'Solid' ? LineStyle.Solid : p.style === 'Dotted' ? LineStyle.Dotted : LineStyle.Dashed;
      // Each level gets its own color, on the line and on its price-axis label.
      const mk = (title, color) => h.pline({ title, color, lineVisible: true, lineStyle, lineWidth: Math.min(4, p.width || 1), axisLabelColor: color, axisLabelTextColor: textOn(color) });
      const L = { pdh: mk('PDH', p.cPdh), pdl: mk('PDL', p.cPdl), pdc: mk('PDC', p.cPdc), op: mk('Open', p.cOpen) };
      if (p.midnight) L.mid = mk('Midnight Open', p.cMid);
      const pdcMin = p.pdc === 'Session close' ? null : clockMinutes(p.pdc === 'Custom' ? p.pdcCustom : p.pdc) ?? 960;
      const openMin = p.open === 'Session open' ? null : clockMinutes(p.open === 'Custom' ? p.openCustom : p.open) ?? 570;
      const show = (l, price) => l.applyOptions(price == null || !isFinite(price) ? { lineVisible: false, axisLabelVisible: false } : { price, lineVisible: true, axisLabelVisible: true });
      return {
        update(bs) {
          if (ctx.tf.sec >= 86400 || !bs.length) { Object.values(L).forEach((l) => show(l, null)); return; }
          const ss = sessions(bs, ctx.sessionKey);
          const prev = ss.length >= 2 ? ss[ss.length - 2] : null, cur = ss[ss.length - 1];
          let hi = null, lo = null;
          if (prev) { hi = -Infinity; lo = Infinity; for (let i = prev.from; i <= prev.to; i++) { hi = Math.max(hi, bs[i].high); lo = Math.min(lo, bs[i].low); } }
          show(L.pdh, hi); show(L.pdl, lo);
          const t = timeLevels(bs, ctx.tf.sec, openMin);
          const openIdx = openMin == null ? (prev ? cur.from : -1) : t.openIdx;
          show(L.op, openIdx >= 0 ? bs[openIdx].open : null);
          const pdcIdx = pdcMin == null ? (prev ? prev.to : -1) : closeAtIdx(bs, pdcMin, openIdx >= 0 ? openIdx : bs.length);
          show(L.pdc, pdcIdx >= 0 ? bs[pdcIdx].close : null);
          if (L.mid) show(L.mid, t.midIdx >= 0 ? bs[t.midIdx].open : null);
        },
        legend() { return []; },
        destroy: h.destroy,
      };
    },
  },

  fsessions: {
    name: 'Futures sessions (Asia, London, New York)', short: 'Sessions', cat: 'Technicals',
    desc: 'Shades the Asia, London and New York sessions on intraday charts. Times are New York time and can be changed',
    params: [
      { key: 'asia', label: 'Show Asia', type: 'bool', def: true },
      { key: 'asiaStart', label: 'Asia start (New York)', type: 'text', def: '6:00 PM' },
      { key: 'asiaEnd', label: 'Asia end (New York)', type: 'text', def: '3:00 AM' },
      { key: 'asiaColor', label: 'Asia color', type: 'color', def: '#ab47bc' },
      { key: 'london', label: 'Show London', type: 'bool', def: true },
      { key: 'londonStart', label: 'London start (New York)', type: 'text', def: '3:00 AM' },
      { key: 'londonEnd', label: 'London end (New York)', type: 'text', def: '9:30 AM' },
      { key: 'londonColor', label: 'London color', type: 'color', def: '#2962ff' },
      { key: 'ny', label: 'Show New York', type: 'bool', def: false },
      { key: 'nyStart', label: 'New York start (New York)', type: 'text', def: '9:30 AM' },
      { key: 'nyEnd', label: 'New York end (New York)', type: 'text', def: '4:00 PM' },
      { key: 'nyColor', label: 'New York color', type: 'color', def: '#ff9800' },
      { key: 'style', label: 'Shading', type: 'select', options: ['Full height', 'Session range box'], def: 'Full height' },
      { key: 'opacity', label: 'Shading strength (%)', type: 'int', def: 10, min: 1 },
      { key: 'labels', label: 'Show session names', type: 'bool', def: true },
      { key: 'hilo', label: 'Show session high/low lines', type: 'bool', def: false },
    ],
    create(ctx, p) {
      const h = makeHandle(ctx);
      const defs = [['asia', 'Asia'], ['london', 'London'], ['ny', 'New York']].filter(([k]) => p[k]).map(([k, name]) => {
        const d = INDICATORS.fsessions.params;
        const def = (key) => d.find((x) => x.key === key).def;
        return { name, color: p[k + 'Color'] || def(k + 'Color'),
          start: clockMinutes(p[k + 'Start']) ?? clockMinutes(def(k + 'Start')), end: clockMinutes(p[k + 'End']) ?? clockMinutes(def(k + 'End')) };
      });
      const prim = h.prim(new SessionShade(p, ctx));
      let n = -1, lastT = null;
      return {
        update(bs, kind) {
          prim.bars = bs;
          if (ctx.tf.sec >= 86400 || !bs.length) { prim.runs = []; n = -1; prim.requestUpdate?.(); return; }
          // live ticks: the runs only change when a bar is added (the last run's high/low can move)
          if (kind === 'update' && bs.length === n && bs[n - 1].time === lastT) { prim.refreshLast(); return; }
          n = bs.length; lastT = bs[n - 1].time;
          prim.runs = sessionRuns(bs, ctx.tf.sec, defs);
          prim.requestUpdate?.();
        },
        legend() { return []; },
        destroy: h.destroy,
      };
    },
  },

  trange: {
    name: 'Time range box (high/low of a time window)', short: 'Range box', cat: 'Technicals',
    desc: 'Each day, boxes the high and low of a time window (New York time, default 7:00–9:30 AM) with a dotted 50% midline. Intraday charts only',
    params: [
      { key: 'start', label: 'Start time (New York)', type: 'text', def: '7:00 AM' },
      { key: 'end', label: 'End time (New York)', type: 'text', def: '9:30 AM' },
      { key: 'color', label: 'Box color', type: 'color', def: '#2962ff' },
      { key: 'opacity', label: 'Fill strength (%)', type: 'int', def: 12, min: 1 },
      { key: 'mid', label: 'Show 50% midline (dotted)', type: 'bool', def: true },
      { key: 'midColor', label: 'Midline color', type: 'color', def: '#2962ff' },
      { key: 'extend', label: 'Extend high/low/50% lines to the right after the window', type: 'bool', def: false },
      { key: 'extendEnd', label: 'Extend until (New York)', type: 'text', def: '4:00 PM' },
      { key: 'prices', label: "Show the latest box's high/low/50% on the price axis", type: 'bool', def: false },
      { key: 'days', label: 'Days to show (0 = all)', type: 'int', def: 0, min: 0 },
    ],
    create(ctx, p) {
      const h = makeHandle(ctx);
      const d = (key) => INDICATORS.trange.params.find((x) => x.key === key).def;
      const def = { name: 'Range', color: p.color || d('color'),
        start: clockMinutes(p.start) ?? clockMinutes(d('start')), end: clockMinutes(p.end) ?? clockMinutes(d('end')) };
      const extEnd = p.extend ? clockMinutes(p.extendEnd) ?? clockMinutes(d('extendEnd')) : null;
      const prim = h.prim(new RangeBox(p, ctx));
      const axis = p.prices ? [['H', 'hi'], ['50%', 'mid'], ['L', 'lo']].filter(([, k]) => k !== 'mid' || p.mid)
        .map(([title, k]) => ({ k, l: h.pline({ title, axisLabelVisible: false, color: k === 'mid' ? (p.midColor || def.color) : def.color }) })) : [];
      const showAxis = () => {
        const r = prim.runs[prim.runs.length - 1];
        for (const a of axis) {
          if (!r) { a.l.applyOptions({ axisLabelVisible: false }); continue; }
          a.l.applyOptions({ axisLabelVisible: true, price: a.k === 'mid' ? (r.hi + r.lo) / 2 : r[a.k] });
        }
      };
      let n = -1, lastT = null;
      return {
        update(bs, kind) {
          prim.bars = bs;
          if (ctx.tf.sec >= 86400 || !bs.length) { prim.runs = []; n = -1; showAxis(); prim.requestUpdate?.(); return; }
          // live ticks: the boxes only change when a bar is added (the newest box's high/low can move)
          if (kind === 'update' && bs.length === n && bs[n - 1].time === lastT) { prim.refreshLast(); showAxis(); return; }
          n = bs.length; lastT = bs[n - 1].time;
          let runs = sessionRuns(bs, ctx.tf.sec, [def]);
          if (p.days > 0) runs = runs.slice(-p.days);
          if (extEnd != null) for (const r of runs) r.ext = extendTo(bs, r, def.end, extEnd);
          prim.runs = runs;
          showAxis();
          prim.requestUpdate?.();
        },
        legend() { return [{ v: `${fmtClock(def.start)}–${fmtClock(def.end)}`, c: def.color }]; },
        destroy: h.destroy,
      };
    },
  },

  spxlevels: {
    name: 'SPX Levels (XSP)', short: 'SPX Levels', cat: 'Technicals',
    desc: "Today's pre-market SPX levels, drawn across the session (default 9:30 AM–4:00 PM New York). Enter them as posted SPX prices; on an XSP chart they are divided by 10. 0 hides a level",
    params: [
      { key: 'chartType', label: 'Chart (Auto: XSP divides by 10, anything else as posted)', type: 'select', options: ['Auto', 'XSP', 'SPX'], def: 'Auto' },
      { key: 'callTrigger', label: 'Call trigger', type: 'float', def: 0 },
      { key: 'callStop', label: 'Call stop', type: 'float', def: 0 },
      { key: 'UT1', label: 'UT1', type: 'float', def: 0 },
      { key: 'UT2', label: 'UT2', type: 'float', def: 0 },
      { key: 'UT3', label: 'UT3', type: 'float', def: 0 },
      { key: 'putTrigger', label: 'Put trigger', type: 'float', def: 0 },
      { key: 'putStop', label: 'Put stop', type: 'float', def: 0 },
      { key: 'DT1', label: 'DT1', type: 'float', def: 0 },
      { key: 'DT2', label: 'DT2', type: 'float', def: 0 },
      { key: 'DT3', label: 'DT3', type: 'float', def: 0 },
      { key: 'start', label: 'Lines start (New York)', type: 'text', def: '9:30 AM' },
      { key: 'end', label: 'Lines end (New York)', type: 'text', def: '4:00 PM' },
      { key: 'upColor', label: 'UT color', type: 'color', def: '#26a69a' },
      { key: 'trigColor', label: 'Trigger color', type: 'color', def: '#ff9800' },
      { key: 'stopColor', label: 'Stop color', type: 'color', def: '#8a8d96' },
      { key: 'dnColor', label: 'DT color', type: 'color', def: '#ef5350' },
    ],
    create(ctx, p) {
      const h = makeHandle(ctx);
      const d = (key) => INDICATORS.spxlevels.params.find((x) => x.key === key).def;
      const xsp = p.chartType === 'XSP' || (p.chartType !== 'SPX' && /XSP/i.test(ctx.info?.symbol || ''));
      const div = xsp ? 10 : 1;
      const label = xsp ? 'SPX levels / 10 (XSP)' : 'SPX levels as posted';
      const startM = clockMinutes(p.start) ?? clockMinutes(d('start')), endM = clockMinutes(p.end) ?? clockMinutes(d('end'));
      const levels = [
        ['UT3', 'UT3', p.upColor], ['UT2', 'UT2', p.upColor], ['UT1', 'UT1', p.upColor],
        ['callTrigger', 'CT', p.trigColor, 2], ['callStop', 'CS', p.stopColor, 1, true],
        ['putStop', 'PS', p.stopColor, 1, true], ['putTrigger', 'PT', p.trigColor, 2],
        ['DT1', 'DT1', p.dnColor], ['DT2', 'DT2', p.dnColor], ['DT3', 'DT3', p.dnColor],
      ].filter(([k]) => +p[k] > 0).map(([k, title, color, width = 1, dashed = false]) => {
        const price = Math.round((+p[k] / div) * 100) / 100;
        // price-axis tag with the level's name; the line itself is drawn by the primitive for the time window only
        h.pline({ title, price, color, axisLabelColor: color, axisLabelTextColor: textOn(color) });
        return { price, color, width, dashed };
      });
      const prim = h.prim(new LevelLines(ctx, levels));
      return {
        update(bs) {
          if (!bs.length) { prim.win = null; prim.requestUpdate?.(); return; }
          const last = bs[bs.length - 1].time;
          if (ctx.tf.sec >= 86400) { prim.win = [last, last]; prim.requestUpdate?.(); return; }
          // the window on the New York date of the newest bar; it may run past the last bar (into the future)
          const day0 = last - (last % 60) - etClock(last).m * 60;
          const t0 = day0 + startM * 60, t1 = day0 + (endM > startM ? endM : endM + 1440) * 60;
          prim.win = [t0, t1];
          prim.requestUpdate?.();
        },
        legend() { return [{ v: `${label} · ${fmtClock(startM)}–${fmtClock(endM)}`, c: '#8a8d96' }]; },
        destroy: h.destroy,
      };
    },
  },

  expmove: {
    name: 'Expected Move (options implied range)', short: 'Expected Move', cat: 'Technicals',
    desc: 'The price range the options market expects by each expiration, from ATM implied volatility, drawn as a widening range from the current price',
    params: [
      { key: 'mode', label: 'Mode', type: 'select', options: ['Listed expirations', 'Fixed terms'], def: 'Listed expirations' },
      { key: 'horizon', label: 'Horizon', type: 'select', options: Object.keys(EM_HORIZON), def: '1 month' },
      { key: 'sd', label: 'Std Dev (1 ≈ 68%, 2 ≈ 95%, 3 ≈ 99.7%)', type: 'select', options: ['1', '2', '3'], def: '1' },
      { key: 'ivSource', label: 'Volatility', type: 'select', options: ['Auto', 'Manual IV'], def: 'Auto' },
      { key: 'manualIv', label: 'Manual IV (% per year, e.g. 18)', type: 'float', def: 20 },
      { key: 'upColor', label: 'Upper bound color', type: 'color', def: '#26a69a' },
      { key: 'dnColor', label: 'Lower bound color', type: 'color', def: '#ef5350' },
      { key: 'fill', label: 'Fill above and below the current price', type: 'bool', def: true },
      { key: 'opacity', label: 'Fill strength (%)', type: 'int', def: 10, min: 1 },
      { key: 'dates', label: 'Show expiration dates', type: 'bool', def: true },
      { key: 'prices', label: 'Show the bounds on the price axis', type: 'bool', def: true },
      { key: 'earnings', label: 'Mark upcoming earnings (tastytrade)', type: 'bool', def: true },
    ],
    create(ctx, p) {
      const h = makeHandle(ctx);
      const sdMult = Math.max(1, Math.min(3, parseInt(p.sd, 10) || 1));
      const prim = h.prim(new ExpectedMoveCone(ctx, p));
      const axis = p.prices ? { up: h.pline({ title: `EM +${sdMult}σ`, color: p.upColor, axisLabelVisible: false, axisLabelColor: p.upColor, axisLabelTextColor: textOn(p.upColor) }),
        dn: h.pline({ title: `EM −${sdMult}σ`, color: p.dnColor, axisLabelVisible: false, axisLabelColor: p.dnColor, axisLabelTextColor: textOn(p.dnColor) }) } : null;
      let bars = [], vol = null, loaded = false, note = 'loading…', alive = true;
      const sym = ctx.info?.symbol;
      const recompute = () => {
        const n = bars.length;
        prim.pts = []; prim.anchor = null;
        if (!n) return;
        if (ctx.tf.sec >= 2592000) { note = 'not on monthly charts'; return; }
        let v = vol;
        if (p.ivSource === 'Manual IV') v = p.manualIv > 0 ? { label: 'manual IV', expirations: [], terms: [{ days: 30, iv: p.manualIv / 100 }] } : null;
        else if (!loaded) return; // wait for the options data, don't flash a historical-volatility range first
        else if (!v || (!v.expirations.length && !v.terms.length)) { const hv = barsHv(bars, ctx); v = hv ? { label: 'historical volatility of the chart (no options data)', expirations: [], terms: [{ days: 30, iv: hv }] } : null; }
        if (!v) { if (note !== 'loading…') note = 'no volatility data'; return; }
        const last = bars[n - 1];
        const now = Math.max(last.time, Math.floor(Date.now() / 1000));
        const all = emPoints(v, p.mode, now, ctx.info?.kind === 'crypto');
        // half a day of slack: next Friday's 4 PM expiration is ~7.3 days away during Friday's session
        let pts = all.filter((q) => q.days <= (EM_HORIZON[p.horizon] ?? 31) + 0.5);
        if (!pts.length && all.length) pts = [all[0]]; // always at least the nearest expiration
        if (p.horizon === 'Nearest') pts = pts.slice(0, 1);
        // weekly charts: one bar can hold several expirations, keep the latest in each bar
        if (ctx.tf.sec >= 86400) pts = pts.filter((q, i) => i === pts.length - 1 || Math.floor((pts[i + 1].t - last.time) / ctx.tf.sec) !== Math.floor((q.t - last.time) / ctx.tf.sec));
        const price = last.close;
        for (const q of pts) { const m = price * q.iv * Math.sqrt(q.days / 365) * sdMult; q.up = price + m; q.dn = price - m; q.move = m; }
        prim.anchor = { t: last.time, price, now }; prim.pts = pts; prim.v = v; prim.sd = sdMult;
        prim.allDays = ctx.info?.kind === 'crypto';
        // next earnings report: before the open -> 9:30 AM, after the close -> 4:00 PM, unknown -> 4:00 PM
        const er = p.earnings !== false && p.ivSource !== 'Manual IV' ? vol?.earnings : null;
        prim.earn = er ? { ...er, t: nyCloseTime(er.date) - (er.when === 'BTO' ? 390 * 60 : 0) } : null;
        if (prim.earn && prim.earn.t <= now) prim.earn = null; // already reported (earlier today)
        // after-close earnings on an expiration day come after that expiration's 4 PM close: strictly before
        if (prim.earn) prim.earn.inside = pts.length > 0 && prim.earn.t < pts[pts.length - 1].t;
        note = '';
        prim.label = v.label;
      };
      const showAxis = () => {
        if (!axis) return;
        const q = prim.pts[prim.pts.length - 1];
        axis.up.applyOptions(q ? { price: q.up, axisLabelVisible: true } : { axisLabelVisible: false });
        axis.dn.applyOptions(q ? { price: q.dn, axisLabelVisible: true } : { axisLabelVisible: false });
      };
      const load = async () => {
        if (p.ivSource === 'Manual IV' || !sym) { note = ''; return; }
        try { vol = await fetchExpectedMove(sym); } catch { vol = null; }
        if (!alive) return;
        loaded = true;
        note = '';
        recompute(); showAxis(); prim.requestUpdate?.();
      };
      load();
      const timer = setInterval(load, 10 * 60000);
      return {
        update(bs) { bars = bs; recompute(); showAxis(); prim.requestUpdate?.(); },
        legend() {
          if (note) return [{ v: note, c: '#8a8d96' }];
          const q = prim.pts[prim.pts.length - 1]; if (!q) return [];
          const pct = (q.move / prim.anchor.price) * 100;
          const out = [{ v: fmt(q.up), c: p.upColor }, { v: fmt(q.dn), c: p.dnColor },
            { v: `±${fmt(q.move)} (${pct.toFixed(2)}%) by ${fmtDay(q.t)} · ${sdMult}σ · IV ${(q.iv * 100).toFixed(1)}% · ${prim.label}`, c: '#8a8d96' }];
          const e = prim.earn;
          if (e) out.push({ v: `Earnings ${fmtDay(e.t)}${e.when === 'BTO' ? ' before open' : e.when === 'AMC' ? ' after close' : ''}${e.estimated ? ' (est.)' : ''}${e.inside ? ', inside this range' : ', after this range'}`, c: e.inside ? EARN_COLOR : '#8a8d96' });
          return out;
        },
        destroy() { alive = false; clearInterval(timer); h.destroy(); },
      };
    },
  },

  rsi: {
    name: 'Relative Strength Index', short: 'RSI', cat: 'Technicals', pane: true, desc: 'Momentum oscillator 0-100',
    params: [{ key: 'length', label: 'Length', type: 'int', def: 14, min: 2 }, SRC, { key: 'color', label: 'Color', type: 'color', def: '#7e57c2' }],
    create(ctx, p) {
      const h = makeHandle(ctx);
      const s = h.add(LineSeries, lineOpts(p.color, 1.5), ctx.paneIndex);
      for (const [v, c] of [[70, '#ef535088'], [50, '#8a8d9655'], [30, '#26a69a88']]) s.createPriceLine({ price: v, color: c, lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: false });
      let vals = [], idx = new Map();
      return {
        update(bs) {
          const c = bs.map((b) => src(b, p.source)); const g = [0], l = [0];
          for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g.push(Math.max(d, 0)); l.push(Math.max(-d, 0)); }
          const ag = rma(g.slice(1), p.length), al = rma(l.slice(1), p.length);
          vals = [null, ...ag.map((a, i) => (a == null ? null : al[i] === 0 ? 100 : 100 - 100 / (1 + a / al[i])))];
          s.setData(toLine(bs, vals)); idx = indexer(bs);
        },
        legend(t) { const i = idx.get(t); return i == null || vals[i] == null ? [] : [{ v: vals[i].toFixed(2), c: p.color }]; },
        destroy: h.destroy,
      };
    },
  },

  macd: {
    name: 'MACD', short: 'MACD', cat: 'Technicals', pane: true, desc: 'Moving average convergence/divergence',
    params: [{ key: 'fast', label: 'Fast', type: 'int', def: 12 }, { key: 'slow', label: 'Slow', type: 'int', def: 26 }, { key: 'signal', label: 'Signal', type: 'int', def: 9 }, SRC],
    create(ctx, p) {
      const h = makeHandle(ctx);
      const hist = h.add(HistogramSeries, { priceLineVisible: false, lastValueVisible: false }, ctx.paneIndex);
      const m = h.add(LineSeries, lineOpts('#2962ff', 1.5), ctx.paneIndex);
      const sg = h.add(LineSeries, lineOpts('#ff6d00', 1.5), ctx.paneIndex);
      let M = [], S = [], H = [], idx = new Map();
      return {
        update(bs) {
          const c = bs.map((b) => src(b, p.source)); const f = ema(c, p.fast), sl = ema(c, p.slow);
          M = c.map((_, i) => (f[i] == null || sl[i] == null ? null : f[i] - sl[i]));
          const first = M.findIndex((x) => x != null);
          const sig = first < 0 ? [] : ema(M.slice(first), p.signal);
          S = M.map((_, i) => (i < first ? null : sig[i - first]));
          H = M.map((x, i) => (x == null || S[i] == null ? null : x - S[i]));
          m.setData(toLine(bs, M)); sg.setData(toLine(bs, S));
          hist.setData(bs.map((b, i) => (H[i] == null ? { time: b.time } : { time: b.time, value: H[i], color: H[i] >= 0 ? (H[i] >= (H[i - 1] ?? 0) ? '#26a69a' : '#b2dfdb') : (H[i] <= (H[i - 1] ?? 0) ? '#ef5350' : '#ffcdd2') })));
          idx = indexer(bs);
        },
        legend(t) { const i = idx.get(t); return i == null || M[i] == null ? [] : [{ v: (H[i] ?? 0).toFixed(3), c: '#26a69a' }, { v: M[i].toFixed(3), c: '#2962ff' }, { v: (S[i] ?? 0).toFixed(3), c: '#ff6d00' }]; },
        destroy: h.destroy,
      };
    },
  },

  atr: {
    name: 'Average True Range', short: 'ATR', cat: 'Technicals', pane: true, desc: 'Volatility (Wilder smoothing)',
    params: [{ key: 'length', label: 'Length', type: 'int', def: 14 }, { key: 'color', label: 'Color', type: 'color', def: '#ef5350' }],
    create(ctx, p) {
      const h = makeHandle(ctx);
      const s = h.add(LineSeries, lineOpts(p.color, 1.5), ctx.paneIndex);
      let vals = [], idx = new Map();
      return {
        update(bs) {
          const tr = bs.map((b, i) => (i ? Math.max(b.high - b.low, Math.abs(b.high - bs[i - 1].close), Math.abs(b.low - bs[i - 1].close)) : b.high - b.low));
          vals = rma(tr, p.length); s.setData(toLine(bs, vals)); idx = indexer(bs);
        },
        legend(t) { const i = idx.get(t); return i == null || vals[i] == null ? [] : [{ v: fmt(vals[i]), c: p.color }]; },
        destroy: h.destroy,
      };
    },
  },

  vpvr: profileDef('vpvr', 'Volume Profile, Visible Range', 'VPVR', 'Volume by price for the bars on screen, buy/sell estimated from bars'),
  svp: profileDef('svp', 'Session Volume Profile', 'SVP', 'Volume by price for each trading session'),
  frvp: profileDef('frvp', 'Volume Profile, Fixed Range', 'FRVP', 'Volume by price between two times. Use the range tool in the left toolbar to place it.'),
  tpo: profileDef('tpo', 'TPO (Market Profile)', 'TPO', 'Time-at-price letters per session with POC, value area and initial balance'),
};

function maDef(name, short, fn, color) {
  return {
    name, short, cat: 'Technicals', desc: `${short} overlay`,
    params: [{ key: 'length', label: 'Length', type: 'int', def: 20, min: 1 }, SRC, { key: 'color', label: 'Color', type: 'color', def: color }, { key: 'width', label: 'Line width', type: 'int', def: 1, min: 1 }],
    create(ctx, p) {
      const h = makeHandle(ctx);
      const s = h.add(LineSeries, lineOpts(p.color, p.width));
      let vals = [], idx = new Map();
      return {
        update(bs) { vals = fn(bs.map((b) => src(b, p.source)), p.length); s.setData(toLine(bs, vals)); idx = indexer(bs); },
        legend(t) { const i = idx.get(t); return i == null || vals[i] == null ? [] : [{ v: fmt(vals[i]), c: p.color }]; },
        destroy: h.destroy,
      };
    },
  };
}

function vwapLike(ctx, p, { session }) {
  const h = makeHandle(ctx);
  const mults = String(p.bands || '').split(',').map(Number).filter((x) => x > 0).slice(0, 3);
  const main = h.add(LineSeries, lineOpts(p.color, 2, { title: session ? 'VWAP' : 'AVWAP' }));
  const bandSeries = mults.map(() => [h.add(LineSeries, lineOpts(p.color + '88', 1, { lastValueVisible: false })), h.add(LineSeries, lineOpts(p.color + '88', 1, { lastValueVisible: false }))]);
  const fill = p.fill !== false && mults.length ? h.prim(new BandFillPrimitive(p.color + '12')) : null;
  let V = [], SD = [], idx = new Map();
  return {
    update(bs) {
      V = new Array(bs.length).fill(null); SD = new Array(bs.length).fill(null);
      const resets = new Set();
      let pv = 0, vv = 0, p2v = 0, key = null;
      const start = session ? 0 : bs.findIndex((b) => b.time >= p.anchor);
      if (start < 0) { main.setData([]); bandSeries.forEach(([a, b]) => { a.setData([]); b.setData([]); }); return; }
      for (let i = start; i < bs.length; i++) {
        const b = bs[i];
        if (session) { const k = ctx.sessionKey(b.time); if (k !== key) { key = k; pv = vv = p2v = 0; resets.add(i); } }
        const tp = (b.high + b.low + b.close) / 3, v = b.volume || 0;
        pv += tp * v; vv += v; p2v += tp * tp * v;
        V[i] = vv > 0 ? pv / vv : tp;
        SD[i] = vv > 0 ? Math.sqrt(Math.max(0, p2v / vv - V[i] * V[i])) : 0;
      }
      const mk = (fn) => { const out = []; for (let i = start; i < bs.length; i++) { const d = { time: bs[i].time, value: fn(i) }; if (resets.has(i) && i > start) { d.color = 'transparent'; d.reset = true; } out.push(d); } return out; };
      main.setData(mk((i) => V[i]));
      bandSeries.forEach(([u, d], k) => { u.setData(mk((i) => V[i] + mults[k] * SD[i])); d.setData(mk((i) => V[i] - mults[k] * SD[i])); });
      if (fill) { const k = mults.length - 1; fill.setData(mk((i) => V[i] + mults[k] * SD[i]), mk((i) => V[i] - mults[k] * SD[i])); }
      idx = indexer(bs);
    },
    legend(t) { const i = idx.get(t); return i == null || V[i] == null ? [] : [{ v: fmt(V[i]), c: p.color }]; },
    destroy: h.destroy,
  };
}

function profileDef(kind, name, short, desc) {
  const common = [
    { key: 'vaPct', label: 'Value area %', type: 'int', def: 70, min: 10 },
    { key: 'pocColor', label: 'POC color', type: 'color', def: kind === 'tpo' ? '#f0b90b' : '#e0e3eb' },
    { key: 'vaLineColor', label: 'VAH / VAL line color', type: 'color', def: '#8a8d96' },
    { key: 'axisLabels', label: 'POC / VAH / VAL labels on price axis', type: 'bool', def: true },
  ];
  const vpStyle = [
    { key: 'split', label: 'Split buy / sell (estimated from bars)', type: 'bool', def: true },
    { key: 'buyColor', label: 'Buy color', type: 'color', def: '#26a69a' },
    { key: 'sellColor', label: 'Sell color', type: 'color', def: '#ef5350' },
    { key: 'color', label: 'Volume color (no split)', type: 'color', def: '#4a5a7a' },
    { key: 'vaColor', label: 'Value-area color (no split)', type: 'color', def: '#5d7bd6' },
    { key: 'labels', label: 'Show volume numbers', type: 'bool', def: kind === 'vpvr' },
    { key: 'lines', label: 'Show POC / VA lines', type: 'bool', def: true },
  ];
  const params = {
    vpvr: [{ key: 'rows', label: 'Rows', type: 'int', def: 30, min: 5 }, { key: 'placement', label: 'Placement', type: 'select', options: ['left', 'right'], def: 'left' },
      { key: 'widthPct', label: 'Width (% of chart)', type: 'int', def: 28, min: 5 }, ...vpStyle, ...common],
    svp: [{ key: 'rows', label: 'Rows per session (approx.)', type: 'int', def: 30, min: 5 }, { key: 'widthPct', label: 'Width (% of session)', type: 'int', def: 45, min: 5 }, ...vpStyle, ...common],
    frvp: [{ key: 'from', label: 'From', type: 'time', def: 0 }, { key: 'to', label: 'To', type: 'time', def: 0 }, { key: 'rows', label: 'Rows', type: 'int', def: 40, min: 5 },
      { key: 'widthPct', label: 'Width (% of range)', type: 'int', def: 60, min: 5 }, ...vpStyle, ...common],
    tpo: [{ key: 'period', label: 'Period (minutes)', type: 'int', def: 30, min: 1 }, { key: 'rows', label: 'Rows per session (approx.)', type: 'int', def: 40, min: 5 },
      { key: 'ibPeriods', label: 'Initial balance periods', type: 'int', def: 2, min: 1 }, { key: 'letters', label: 'Draw letters (blocks when zoomed out)', type: 'bool', def: true },
      { key: 'ib', label: 'Show initial balance', type: 'bool', def: true }, { key: 'extendPoc', label: 'Extend last POC to the right', type: 'bool', def: true }, ...common],
  }[kind];
  return {
    name, short, cat: 'Volume & profile', desc, params,
    create(ctx, p) {
      const h = makeHandle(ctx);
      const owner = { style: { ...p, widthPct: p.widthPct ?? 100 }, zOrder: 'bottom', prepare: null };
      const prim = h.prim(new ProfilePrimitive(owner));
      const lab = (title, c, tc) => h.pline({ title, color: c, axisLabelColor: c, axisLabelTextColor: tc, axisLabelVisible: false });
      const pre = kind === 'svp' || kind === 'tpo' ? 'd' : '';
      const L = { poc: lab(pre + 'POC', p.pocColor, '#131313'), vah: lab(pre + 'VAH', '#2a2e39', '#d1d4dc'), val: lab(pre + 'VAL', '#2a2e39', '#d1d4dc') };
      const setLabels = (prof) => {
        const on = !!(p.axisLabels && prof);
        L.poc.applyOptions({ axisLabelVisible: on, price: prof?.pocPrice || 0 });
        L.vah.applyOptions({ axisLabelVisible: on, price: prof?.vah || 0 });
        L.val.applyOptions({ axisLabelVisible: on, price: prof?.val || 0 });
      };
      const va = p.vaPct / 100;
      let bars = [], profs = [], cacheKey = '', lastProf = null, note = '';
      const intraday = () => ctx.tf.sec < 86400;

      function rowSizeForSessions(ss) {
        const ranges = ss.map((s) => { let hi = -Infinity, lo = Infinity; for (let i = s.from; i <= s.to; i++) { hi = Math.max(hi, bars[i].high); lo = Math.min(lo, bars[i].low); } return hi - lo; }).filter((x) => x > 0).sort((a, b) => a - b);
        return niceStep((ranges[Math.floor(ranges.length / 2)] || 1) / p.rows);
      }

      function rebuild() {
        profs = []; lastProf = null; note = '';
        if (kind === 'svp' || kind === 'tpo') {
          if (!intraday()) { note = `${short} needs an intraday time frame`; return; }
          const ss = sessions(bars, ctx.sessionKey).slice(-60);
          const rs = rowSizeForSessions(ss);
          const per = Math.max(p.period * 60, ctx.tf.sec);
          for (const s of ss) {
            const sb = bars.slice(s.from, s.to + 1);
            const prof = kind === 'svp' ? volumeProfile(sb, rs, va) : tpoProfile(sb, sb[0].time, per, rs, va, p.ibPeriods);
            if (prof) profs.push({ prof, t0: sb[0].time, t1: sb[sb.length - 1].time });
          }
          lastProf = profs[profs.length - 1]?.prof || null;
        } else if (kind === 'frvp') {
          const from = p.from || bars[Math.max(0, bars.length - 100)]?.time, to = p.to || bars[bars.length - 1]?.time;
          const sb = bars.filter((b) => b.time >= Math.min(from, to) && b.time <= Math.max(from, to));
          if (sb.length) {
            let hi = -Infinity, lo = Infinity; for (const b of sb) { hi = Math.max(hi, b.high); lo = Math.min(lo, b.low); }
            const prof = volumeProfile(sb, niceStep((hi - lo) / p.rows), va);
            if (prof) { profs.push({ prof, t0: Math.min(from, to), t1: Math.max(from, to) }); lastProf = prof; }
          }
        }
        setLabels(lastProf);
      }

      owner.prepare = () => {
        const tsApi = ctx.chart.timeScale();
        const spacing = tsApi.options().barSpacing;
        if (kind === 'vpvr') {
          const r = tsApi.getVisibleLogicalRange(); if (!r || !bars.length) { prim.items = []; return; }
          const a = Math.max(0, Math.floor(r.from)), z = Math.min(bars.length - 1, Math.ceil(r.to));
          const key = `${a}:${z}:${bars.length}:${bars[z]?.close}:${bars[z]?.volume}`;
          if (key !== cacheKey) {
            cacheKey = key;
            const sb = bars.slice(a, z + 1);
            let hi = -Infinity, lo = Infinity; for (const b of sb) { hi = Math.max(hi, b.high); lo = Math.min(lo, b.low); }
            lastProf = sb.length ? volumeProfile(sb, niceStep((hi - lo) / p.rows), va) : null;
            setLabels(lastProf);
          }
          prim.items = lastProf ? [{ prof: lastProf, anchor: p.placement, note: p.split ? '≈ buy/sell from bars' : '' }] : [];
          return;
        }
        const items = [];
        const w = ctx.coords.width();
        profs.forEach((pr, i) => {
          const x0 = ctx.coords.timeToX(pr.t0) - spacing / 2;
          const x1 = ctx.coords.timeToX(pr.t1) + spacing / 2;
          if (x1 < 0 || x0 > w) return;
          items.push({ prof: pr.prof, x0, x1, frame: kind === 'frvp', extendPoc: p.extendPoc && i === profs.length - 1 });
        });
        if (note) items.length = 0;
        prim.items = items;
      };

      return {
        update(bs, kindOfUpdate, changed) {
          bars = bs;
          // live ticks: only recompute the session profiles every few seconds (cheap enough, but avoid jank)
          if (kindOfUpdate === 'update' && kind !== 'vpvr') {
            const now = Date.now(); if (now - (this._t || 0) < 2000) return; this._t = now;
          }
          if (kind !== 'vpvr') rebuild();
          cacheKey = '';
          prim.requestUpdate?.();
        },
        legend() { return note ? [{ v: note, c: '#8a8d96' }] : lastProf ? [{ v: `POC ${fmt(lastProf.pocPrice)}`, c: p.pocColor }] : []; },
        destroy: h.destroy,
      };
    },
  };
}

export const CATEGORIES = ['Technicals', 'Volume & profile'];
export function defaults(type) { const o = {}; for (const pr of INDICATORS[type].params) o[pr.key] = pr.def; return o; }

// ---------- futures sessions ----------
// Is minute-of-day m inside [start, end)? Handles sessions that wrap past midnight (Asia: 6 PM - 3 AM).
function inWindow(m, start, end) { return start <= end ? m >= start && m < end : m >= start || m < end; }
// Consecutive runs of bars per session: [{ s (session def), from, to, hi, lo }].
// A bar belongs to the session its middle falls in, so on hourly bars the 9:00 bar counts as New York (9:30 open)
// and no bar is in two sessions. A new run starts at the session's open, or after a gap of more than 4 hours
// (weekend, holiday).
export function sessionRuns(bs, tfSec, defs) {
  const tfMin = tfSec / 60, out = [];
  for (const s of defs) {
    if (s.start == null || s.end == null || s.start === s.end) continue;
    let cur = null;
    for (let i = 0; i < bs.length; i++) {
      const m = etClock(bs[i].time).m, mid = (m + tfMin / 2) % 1440;
      const inside = inWindow(mid, s.start, s.end);
      const fresh = (s.start - m + 1440) % 1440 < tfMin; // the open falls on/inside this bar
      if (inside && cur && !fresh && bs[i].time - bs[cur.to].time <= Math.max(4 * 3600, tfSec)) {
        cur.to = i; cur.hi = Math.max(cur.hi, bs[i].high); cur.lo = Math.min(cur.lo, bs[i].low);
      } else if (inside) {
        cur = { s, from: i, to: i, hi: bs[i].high, lo: bs[i].low }; out.push(cur);
      } else cur = null;
    }
  }
  return out;
}
const hexA = (hex, a) => { const m = /^#?([0-9a-f]{6})/i.exec(hex || ''); return m ? `#${m[1]}${Math.round(Math.max(0, Math.min(1, a)) * 255).toString(16).padStart(2, '0')}` : hex; };
class SessionShade {
  constructor(p, ctx) {
    this.p = p; this.ctx = ctx; this.bars = []; this.runs = [];
    this._views = [{ zOrder: () => 'bottom', renderer: () => this }];
  }
  attached({ requestUpdate }) { this.requestUpdate = requestUpdate; }
  detached() { this.requestUpdate = null; }
  paneViews() { return this._views; }
  updateAllViews() {}
  // the newest bar's high/low may have changed on a live tick
  refreshLast() {
    const n = this.bars.length - 1, b = this.bars[n]; if (!b) return;
    for (const r of this.runs) if (r.to === n) { r.hi = Math.max(r.hi, b.high); r.lo = Math.min(r.lo, b.low); }
    this.requestUpdate?.();
  }
  draw(target) {
    if (!this.runs.length) return;
    const ts = this.ctx.chart.timeScale(), s = this.ctx.main, p = this.p;
    const vr = ts.getVisibleLogicalRange(); if (!vr) return;
    const half = (ts.options().barSpacing || 6) / 2;
    // the light chart is bright, so the same tint looks fainter there: give it a little more
    const alpha = Math.min(0.6, (p.opacity || 10) / 100 * (theme.light ? 1.25 : 1));
    const box = p.style === 'Session range box';
    const bg = this.ctx.chart.options().layout?.background?.color || (theme.light ? '#ffffff' : '#131313');
    target.useMediaCoordinateSpace(({ context: c, mediaSize: sz }) => {
      c.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      c.textBaseline = 'top';
      for (const r of this.runs) {
        if (r.to < vr.from - 1 || r.from > vr.to + 1) continue;
        const x0 = ts.logicalToCoordinate(r.from), x1 = ts.logicalToCoordinate(r.to);
        if (x0 == null || x1 == null) continue;
        const left = Math.floor(x0 - half), w = Math.max(1, Math.ceil(x1 - x0 + 2 * half));
        let top = 0, height = sz.height;
        const yh = s.priceToCoordinate(r.hi), yl = s.priceToCoordinate(r.lo);
        if (box) { if (yh == null || yl == null) continue; top = Math.round(yh) - 0.5; height = Math.max(1, Math.round(yl - yh) + 1); }
        c.fillStyle = hexA(r.s.color, alpha);
        c.fillRect(left, top, w, height);
        if (box) { c.strokeStyle = hexA(r.s.color, Math.min(1, alpha * 5)); c.lineWidth = 1; c.strokeRect(left + 0.5, top, w - 1, height); }
        if (p.hilo && yh != null && yl != null) {
          c.strokeStyle = hexA(r.s.color, 0.85); c.lineWidth = 1; c.setLineDash([4, 3]);
          c.beginPath(); c.moveTo(left, Math.round(yh) + 0.5); c.lineTo(left + w, Math.round(yh) + 0.5); c.moveTo(left, Math.round(yl) + 0.5); c.lineTo(left + w, Math.round(yl) + 0.5); c.stroke();
          c.setLineDash([]);
        }
        if (p.labels) {
          const label = r.s.name, tw = c.measureText(label).width;
          if (tw + 12 > w) continue; // too narrow to label (zoomed out)
          // full height: along the bottom edge, clear of the chart legend in the top-left corner,
          // on a small chart-coloured tag so it reads over volume bars
          const ty = box ? Math.max(2, top - 15) : sz.height - 18;
          if (!box) {
            c.fillStyle = bg; c.fillRect(left + 2, ty - 2, tw + 8, 16);
            c.fillStyle = hexA(r.s.color, Math.min(0.35, alpha * 2.5)); c.fillRect(left + 2, ty - 2, tw + 8, 16);
          }
          c.fillStyle = theme.light ? darken(r.s.color) : r.s.color;
          c.fillText(label, left + 6, ty + 1);
        }
      }
    });
  }
}
// ---------- SPX levels ----------
// Horizontal level lines between two times (win = [t0, t1] in unix seconds). The times can lie after the
// last bar: the x position is extrapolated, so the lines run ahead of price to the end of the session.
class LevelLines {
  constructor(ctx, levels) {
    this.ctx = ctx; this.levels = levels; this.win = null;
    this._views = [{ zOrder: () => 'normal', renderer: () => this }];
  }
  attached({ requestUpdate }) { this.requestUpdate = requestUpdate; }
  detached() { this.requestUpdate = null; }
  paneViews() { return this._views; }
  updateAllViews() {}
  // keep the levels in the price scale's auto-fit while their window is on screen
  autoscaleInfo(from, to) {
    if (!this.win || !this.levels.length) return null;
    const c = this.ctx.coords, a = c.timeToLogical(this.win[0]), b = c.timeToLogical(this.win[1]);
    if (b < from - 1 || a > to + 1) return null;
    const ps = this.levels.map((l) => l.price);
    return { priceRange: { minValue: Math.min(...ps), maxValue: Math.max(...ps) } };
  }
  draw(target) {
    if (!this.win || !this.levels.length) return;
    const ts = this.ctx.chart.timeScale(), s = this.ctx.main, c = this.ctx.coords;
    const half = (ts.options().barSpacing || 6) / 2;
    const xa = ts.logicalToCoordinate(c.timeToLogical(this.win[0])), xb = ts.logicalToCoordinate(c.timeToLogical(this.win[1]));
    if (xa == null || xb == null) return;
    const x0 = Math.round(xa - (this.win[0] === this.win[1] ? half : 0)), x1 = Math.round(xb + (this.win[0] === this.win[1] ? half : 0));
    target.useMediaCoordinateSpace(({ context: g, mediaSize: sz }) => {
      if (x1 < 0 || x0 > sz.width) return;
      for (const l of this.levels) {
        const y = s.priceToCoordinate(l.price); if (y == null) continue;
        const yy = l.width % 2 ? Math.round(y) + 0.5 : Math.round(y);
        g.strokeStyle = ink(l.color); g.lineWidth = l.width; g.setLineDash(l.dashed ? [4, 3] : []);
        g.beginPath(); g.moveTo(Math.max(0, x0), yy); g.lineTo(Math.min(sz.width, x1), yy); g.stroke();
      }
      g.setLineDash([]);
    });
  }
}
// ---------- expected move ----------
const EM_TERMS = [7, 14, 30, 60, 90, 180, 270, 365];
const EARN_COLOR = '#f0b90b';
const emFetches = new Map(); // symbol -> { at, promise }, shared by every chart
function fetchExpectedMove(sym) {
  const hit = emFetches.get(sym);
  if (hit && Date.now() - hit.at < 5 * 60000) return hit.promise;
  const promise = fetch('/api/expected-move?symbol=' + encodeURIComponent(sym)).then((r) => (r.ok ? r.json() : null));
  emFetches.set(sym, { at: Date.now(), promise });
  promise.catch(() => emFetches.delete(sym));
  return promise;
}
// "2026-12-11" -> unix time of 4:00 PM New York that day (when most options stop trading)
export function nyCloseTime(date) {
  const [y, m, d] = date.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, 21) / 1000; // 4 PM EST
  const c = etClock(guess);
  return guess + (960 - c.m) * 60 + (c.d === date ? 0 : c.d < date ? 1440 * 60 : -1440 * 60);
}
function fmtDay(t) { const q = parts(t, 'America/New_York'); return `${['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+q.month]} ${+q.day}`; }
// Implied volatility at `days` from a term structure [{ days, iv }]: total variance (iv² × time) is
// interpolated linearly between the known terms; before the first and after the last the IV stays flat.
export function ivAt(terms, days) {
  if (!terms.length) return null;
  if (days <= terms[0].days || terms.length === 1) return days <= terms[0].days ? terms[0].iv : terms[terms.length - 1].iv;
  for (let i = 1; i < terms.length; i++) {
    const a = terms[i - 1], b = terms[i];
    if (days <= b.days) {
      const w = a.iv ** 2 * a.days + (b.iv ** 2 * b.days - a.iv ** 2 * a.days) * (days - a.days) / (b.days - a.days);
      return Math.sqrt(Math.max(0, w) / days);
    }
  }
  return terms[terms.length - 1].iv;
}
// The points of the range: [{ t, days, iv, date? }]. Listed expirations use each expiration's own ATM IV;
// fixed terms (and data without an option chain) use 7, 14, 30 ... 365 calendar days, IV interpolated.
// The next 4:00 PM New York close on a weekday that is at least an hour away.
function nextClose(now) {
  const d0 = Date.parse(etClock(now).d + 'T12:00:00Z');
  for (let k = 0; k < 8; k++) {
    const day = new Date(d0 + k * 864e5), w = day.getUTCDay();
    if (w === 0 || w === 6) continue;
    const t = nyCloseTime(day.toISOString().slice(0, 10));
    if (t > now + 3600) return t;
  }
  return now + 86400;
}
export function emPoints(v, mode, now, allDays = false) {
  const exps = (v.expirations || []).map((e) => { const t = nyCloseTime(e.date); return { t, days: (t - now) / 86400, iv: e.iv, date: e.date }; })
    .filter((q) => q.days > 1 / 24);
  if (mode !== 'Fixed terms' && exps.length) return exps;
  const terms = exps.length ? exps.map((q) => ({ days: q.days, iv: q.iv })) : [...(v.terms || [])].sort((a, b) => a.days - b.days);
  if (!terms.length) return [];
  const out = EM_TERMS.map((d) => ({ t: now + d * 86400, days: d, iv: ivAt(terms, d) }));
  // without an option chain, the next session's close comes first (for intraday charts), not "now + 1 day",
  // which on a Friday would land on Saturday
  if (!exps.length) { const t = allDays ? now + 86400 : nextClose(now), d = (t - now) / 86400; out.unshift({ t, days: d, iv: ivAt(terms, d) }); }
  return out;
}
// Annualized volatility of the chart's own daily (or weekly) closes, for when no IV is available.
function barsHv(bs, ctx) {
  const closes = []; let perYear = ctx.info?.kind === 'crypto' ? 365 : 252; // crypto trades every day
  if (ctx.tf.sec < 86400) { const ss = sessions(bs, ctx.sessionKey); for (const s of ss) closes.push(bs[s.to].close); }
  else { for (const b of bs) closes.push(b.close); if (ctx.tf.sec >= 604800) perYear = 52; }
  const c = closes.slice(-21), r = [];
  for (let i = 1; i < c.length; i++) if (c[i] > 0 && c[i - 1] > 0) r.push(Math.log(c[i] / c[i - 1]));
  if (r.length < 5) return null;
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  return Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1)) * Math.sqrt(perYear);
}
// Trading days from `from` to `to` (unix seconds): weekdays, each counted from 9:30 AM to 4:00 PM
// New York, so an expiration at 4:00 PM ends a whole day. Crypto counts every calendar day.
export function tradingDays(from, to, allDays) {
  if (!(to > from)) return 0;
  if (allDays) return (to - from) / 86400;
  const OPEN = 570, LEN = 390;
  const pos = (t) => { const c = etClock(t), w = new Date(c.d + 'T12:00:00Z').getUTCDay(); return { d: c.d, wd: w > 0 && w < 6, f: Math.max(0, Math.min(1, (c.m - OPEN) / LEN)) }; };
  const A = pos(from), B = pos(to);
  if (A.d === B.d) return A.wd ? Math.max(0, B.f - A.f) : 0;
  let n = A.wd ? 1 - A.f : 0;
  const end = Date.parse(B.d + 'T12:00:00Z');
  for (let day = Date.parse(A.d + 'T12:00:00Z') + 864e5; day < end; day += 864e5) { const w = new Date(day).getUTCDay(); if (w > 0 && w < 6) n++; }
  return n + (B.wd ? B.f : 0);
}
class ExpectedMoveCone {
  constructor(ctx, p) {
    this.ctx = ctx; this.p = p; this.pts = []; this.anchor = null; this.sd = 1; this.allDays = false;
    this._views = [{ zOrder: () => 'normal', renderer: () => this }];
  }
  attached({ requestUpdate }) { this.requestUpdate = requestUpdate; }
  detached() { this.requestUpdate = null; }
  paneViews() { return this._views; }
  updateAllViews() {}
  draw(target) {
    const a = this.anchor, pts = this.pts; if (!a || !pts.length) return;
    const ts = this.ctx.chart.timeScale(), s = this.ctx.main, c = this.ctx.coords, p = this.p;
    // logicalToCoordinate only takes whole bars: place times between bars by the bar spacing
    const spacing = ts.options().barSpacing || 6;
    const xl = (l) => { const f = Math.floor(l), x = ts.logicalToCoordinate(f); return x == null ? null : x + (l - f) * spacing; };
    // The range starts at the last bar (even over a weekend). Each expiration sits at its date on the
    // chart's future time axis; in between, x follows trading time.
    const lastL = c.timeToLogical(a.t);
    const x0 = xl(lastL), yp = s.priceToCoordinate(a.price);
    if (x0 == null || yp == null) return;
    // The range is spread over trading time: total variance (move²) grows linearly in trading days
    // between the expirations, so it bends like √t and doesn't jump over nights and weekends.
    const U = []; let prevU = 0;
    for (const q of pts) { prevU = Math.max(prevU + 1e-3, tradingDays(a.now, q.t, this.allDays)); U.push(prevU); }
    const moveAt = (u) => {
      if (u <= 0) return 0;
      let u0 = 0, w0 = 0;
      for (let i = 0; i < pts.length; i++) {
        const w1 = pts[i].move ** 2;
        if (u <= U[i] || i === pts.length - 1) return Math.sqrt(Math.max(0, w0 + (w1 - w0) * Math.min(1, (u - u0) / (U[i] - u0))));
        u0 = U[i]; w0 = w1;
      }
      return 0;
    };
    const L = pts.map((q) => c.timeToLogical(q.t));
    const Xu = (u) => { // trading days -> x, linear between (0, last bar) and each expiration
      let u0 = 0, l0 = lastL;
      for (let i = 0; i < pts.length; i++) {
        if (u <= U[i] || i === pts.length - 1) return xl(l0 + (L[i] - l0) * (u - u0) / (U[i] - u0));
        u0 = U[i]; l0 = L[i];
      }
      return null;
    };
    const X = (t) => xl(c.timeToLogical(t));
    const N = 160, up = [[x0, yp]], dn = [[x0, yp]], Ue = U[U.length - 1];
    for (let k = 1; k <= N; k++) {
      const u = Ue * (k / N) ** 2, m = moveAt(u);
      const x = Xu(u), yu = s.priceToCoordinate(a.price + m), yd = s.priceToCoordinate(a.price - m);
      if (x == null || yu == null || yd == null) continue;
      up.push([x, yu]); dn.push([x, yd]);
    }
    const upC = ink(p.upColor || '#26a69a'), dnC = ink(p.dnColor || '#ef5350');
    target.useMediaCoordinateSpace(({ context: g, mediaSize: sz }) => {
      const xe = up[up.length - 1][0];
      if (xe < 0 || x0 > sz.width) return;
      const path = (arr) => { g.beginPath(); arr.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); };
      if (p.fill !== false) {
        const alpha = Math.min(0.6, (p.opacity ?? 10) / 100 * (theme.light ? 1.25 : 1));
        for (const [arr, col] of [[up, upC], [dn, dnC]]) {
          path(arr); g.lineTo(xe, yp); g.closePath(); g.fillStyle = hexA(col, alpha); g.fill();
        }
      }
      g.lineWidth = 1.5; g.setLineDash([]);
      for (const [arr, col] of [[up, upC], [dn, dnC]]) {
        path(arr); g.strokeStyle = col; g.stroke();
        // after the last expiration: flat to the price scale
        const y = arr[arr.length - 1][1];
        g.lineWidth = 1; g.setLineDash([4, 3]); g.beginPath(); g.moveTo(xe, y); g.lineTo(sz.width, y); g.stroke(); g.setLineDash([]); g.lineWidth = 1.5;
      }
      // dots at each expiration, with its date above the upper one
      g.font = '10px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'bottom';
      let lastLabelX = -Infinity;
      for (const q of pts) {
        const x = X(q.t), yu = s.priceToCoordinate(q.up), yd = s.priceToCoordinate(q.dn);
        if (x == null || yu == null || yd == null || x < -5 || x > sz.width + 5) continue;
        g.fillStyle = upC; g.beginPath(); g.arc(x, yu, 2.5, 0, 2 * Math.PI); g.fill();
        g.fillStyle = dnC; g.beginPath(); g.arc(x, yd, 2.5, 0, 2 * Math.PI); g.fill();
        if (p.dates !== false && x - lastLabelX > 44) {
          g.fillStyle = theme.light ? '#555a66' : '#9598a1'; g.fillText(fmtDay(q.t), x, yu - 5); lastLabelX = x;
        }
      }
      // upcoming earnings inside the range: dashed line between the bounds and an "E" badge
      const e = this.earn;
      if (e?.inside) {
        const ue = tradingDays(a.now, e.t, this.allDays), x = Xu(ue), m = moveAt(ue);
        const yu = s.priceToCoordinate(a.price + m), yd = s.priceToCoordinate(a.price - m);
        if (x != null && yu != null && yd != null && x > -10 && x < sz.width + 10) {
          const col = theme.light ? darken(EARN_COLOR) : EARN_COLOR, xx = Math.round(x) + 0.5;
          g.strokeStyle = col; g.lineWidth = 1; g.setLineDash([3, 3]);
          g.beginPath(); g.moveTo(xx, yu); g.lineTo(xx, yd); g.stroke(); g.setLineDash([]);
          const r = 8, cy = yd + r + 4;
          g.fillStyle = col; g.beginPath(); g.arc(xx, cy, r, 0, 2 * Math.PI); g.fill();
          g.fillStyle = '#131722'; g.font = 'bold 10px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
          g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('E', xx, cy + 0.5);
        }
      }
      g.textAlign = 'start';
    });
  }
}
// ---------- time range box ----------
// 420 -> "7:00 AM"
function fmtClock(m) { if (m == null) return '?'; const hr = Math.floor(m / 60), mi = m % 60; return `${hr % 12 || 12}:${String(mi).padStart(2, '0')} ${hr < 12 ? 'AM' : 'PM'}`; }
// Last bar index the box's lines extend to: bars after the window, up to extEnd (New York), without a
// gap of more than 4 hours (weekend, holiday). Stops at the next box.
export function extendTo(bs, r, winEnd, extEnd) {
  let j = r.to;
  if (extEnd === winEnd) return j;
  for (let i = r.to + 1; i < bs.length; i++) {
    if (bs[i].time - bs[i - 1].time > 4 * 3600) break;
    if (!inWindow(etClock(bs[i].time).m, winEnd, extEnd)) break;
    j = i;
  }
  return j;
}
class RangeBox extends SessionShade {
  refreshLast() {
    const n = this.bars.length - 1, b = this.bars[n]; if (!b) return;
    for (const r of this.runs) {
      if (r.to === n) { r.hi = Math.max(r.hi, b.high); r.lo = Math.min(r.lo, b.low); }
    }
    this.requestUpdate?.();
  }
  draw(target) {
    if (!this.runs.length) return;
    const ts = this.ctx.chart.timeScale(), s = this.ctx.main, p = this.p;
    const vr = ts.getVisibleLogicalRange(); if (!vr) return;
    const half = (ts.options().barSpacing || 6) / 2;
    const alpha = Math.min(0.6, (p.opacity ?? 12) / 100 * (theme.light ? 1.25 : 1));
    const color = ink(p.color || '#2962ff'), midColor = ink(p.midColor || color);
    const edge = theme.light ? 0.9 : 0.8;
    target.useMediaCoordinateSpace(({ context: c }) => {
      const hl = (y, x0, x1) => { c.beginPath(); c.moveTo(x0, y); c.lineTo(x1, y); c.stroke(); };
      for (const r of this.runs) {
        const last = Math.max(r.to, r.ext ?? r.to);
        if (last < vr.from - 1 || r.from > vr.to + 1) continue;
        const x0 = ts.logicalToCoordinate(r.from), x1 = ts.logicalToCoordinate(r.to);
        const yh = s.priceToCoordinate(r.hi), yl = s.priceToCoordinate(r.lo), ym = s.priceToCoordinate((r.hi + r.lo) / 2);
        if (x0 == null || x1 == null || yh == null || yl == null) continue;
        const left = Math.floor(x0 - half), w = Math.max(1, Math.ceil(x1 - x0 + 2 * half));
        const top = Math.round(yh) + 0.5, bot = Math.round(yl) + 0.5;
        if (alpha > 0) { c.fillStyle = hexA(color, alpha); c.fillRect(left, top, w, bot - top); }
        c.strokeStyle = hexA(color, edge); c.lineWidth = 1; c.setLineDash([]);
        c.strokeRect(left + 0.5, top, w - 1, bot - top);
        let xe = null;
        if (r.ext != null && r.ext > r.to) {
          const xx = ts.logicalToCoordinate(r.ext);
          if (xx != null) xe = Math.ceil(xx + half);
        }
        if (xe != null) { // extension: thin dashed high/low after the window
          c.strokeStyle = hexA(color, edge * 0.8); c.setLineDash([4, 3]);
          hl(top, left + w, xe); hl(bot, left + w, xe);
        }
        if (p.mid && ym != null) { // 50% line: dotted, like the rectangle tool's
          const y = Math.round(ym) + 0.5;
          c.strokeStyle = hexA(midColor, 0.95); c.setLineDash([2, 2]);
          hl(y, left, xe ?? left + w);
        }
        c.setLineDash([]);
      }
    });
  }
}
// slightly deeper shade of a colour, so labels stay readable on the white chart
function darken(hex) {
  const m = /^#?([0-9a-f]{6})/i.exec(hex || ''); if (!m) return hex;
  const n = parseInt(m[1], 16), f = 0.75;
  return '#' + [n >> 16, (n >> 8) & 255, n & 255].map((v) => Math.round(v * f).toString(16).padStart(2, '0')).join('');
}
