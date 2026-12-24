// Local server for the charting app.
// - Serves the web UI and the Lightweight Charts library.
// - Talks to tastytrade's REST API (OAuth2) to mint a DXLink quote token and resolve symbols.
// - Without a tastytrade login, fetches free delayed prices from Yahoo Finance (see below).
// - Optionally uses a Public.com API secret key for stocks, ETFs, indexes and crypto (see below).
// - Credentials live ONLY in ./config.json (git-ignored) and never leave this machine
//   except to api.tastyworks.com. The browser never sees the client secret or refresh token.
// Read-only market data: no accounts, positions or orders are touched.

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, 'config.json');
const PUBLIC_DIR = path.join(ROOT, 'public');
const USER_AGENT = 'local-charts/0.1';
const FORCE_DEMO = process.argv.includes('--demo');

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { return {}; }
}
function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}
function ttConfig() {
  const t = loadConfig().tastytrade || {};
  const ok = (v) => typeof v === 'string' && v.trim() && !v.startsWith('PASTE_');
  return {
    base: (t.apiBaseUrl || 'https://api.tastyworks.com').replace(/\/$/, ''),
    clientSecret: ok(t.clientSecret) ? t.clientSecret.trim() : null,
    refreshToken: ok(t.refreshToken) ? t.refreshToken.trim() : null,
  };
}
function isConfigured() {
  const c = ttConfig();
  return !FORCE_DEMO && !!(c.clientSecret && c.refreshToken);
}

// ---------------- tastytrade REST ----------------
let access = { token: null, exp: 0 };
let quote = { data: null, exp: 0 };
let lastError = null;

async function getAccessToken() {
  if (access.token && Date.now() < access.exp) return access.token;
  const c = ttConfig();
  if (!c.clientSecret || !c.refreshToken) throw new Error('tastytrade credentials are not configured');
  let r;
  try {
    r = await fetch(`${c.base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT, Accept: 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: c.refreshToken, client_secret: c.clientSecret }),
    });
  } catch (e) { throw new Error(`Could not reach ${c.base} (${e.cause?.code || e.message}). Check your internet connection.`); }
  const body = await r.json().catch(() => ({}));
  if (!r.ok || !body.access_token) {
    throw new Error(`OAuth refresh failed (${r.status}): ${body.error_description || body.error || JSON.stringify(body).slice(0, 200)}`);
  }
  const ttl = Number(body.expires_in) > 0 ? Number(body.expires_in) : 900;
  access = { token: body.access_token, exp: Date.now() + (ttl - 60) * 1000 };
  return access.token;
}

async function tt(pathname, retry = true) {
  const c = ttConfig();
  const token = await getAccessToken();
  const r = await fetch(c.base + pathname, {
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': USER_AGENT, Accept: 'application/json' },
  });
  if (r.status === 401 && retry) { access = { token: null, exp: 0 }; return tt(pathname, false); }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`tastytrade ${pathname} -> ${r.status}: ${body?.error?.message || JSON.stringify(body).slice(0, 200)}`);
  return body.data;
}

async function getQuoteToken(force) {
  if (!force && quote.data && Date.now() < quote.exp) return quote.data;
  const d = await tt('/api-quote-tokens');
  quote = { data: { token: d.token, dxlinkUrl: d['dxlink-url'], level: d.level }, exp: Date.now() + 20 * 3600 * 1000 };
  return quote.data;
}

const resolveCache = new Map();
async function resolveSymbol(sym) {
  sym = String(sym || '').trim().toUpperCase();
  if (!sym) throw new Error('empty symbol');
  if (resolveCache.has(sym)) return resolveCache.get(sym);
  let out;
  if (sym.startsWith('/')) {
    // Futures. "/ES" = product root -> front (active) month. "/ESZ6" = explicit contract.
    const root = sym.slice(1);
    let items = [];
    try { items = (await tt(`/instruments/futures?product-code[]=${encodeURIComponent(root)}`)).items || []; } catch { items = []; }
    let pick = null;
    if (items.length) {
      const live = items.filter((f) => !f['is-closing-only'] && new Date(f['expiration-date']) >= new Date(Date.now() - 864e5));
      pick = live.find((f) => f['active-month']) || live.find((f) => f['next-active-month'])
        || live.sort((a, b) => new Date(a['expiration-date']) - new Date(b['expiration-date']))[0];
    } else {
      pick = await tt(`/instruments/futures/${encodeURIComponent(sym)}`);
    }
    if (!pick || !pick['streamer-symbol']) throw new Error(`No futures contract found for ${sym}`);
    out = { symbol: sym, streamer: pick['streamer-symbol'], contract: pick.symbol,
      name: `${pick['product-code'] || root} futures ${pick.symbol} (exp ${pick['expiration-date']})`, kind: 'future',
      tick: Number(pick['tick-size']) || undefined };
  } else if (/^[A-Z]+\/[A-Z]+$/.test(sym)) {
    const c = await tt(`/instruments/cryptocurrencies/${encodeURIComponent(sym)}`);
    out = { symbol: sym, streamer: c['streamer-symbol'] || sym, name: c.description || sym, kind: 'crypto' };
  } else {
    let name = sym; let streamer = sym; let kind = 'equity';
    try {
      const e = await tt(`/instruments/equities/${encodeURIComponent(sym)}`);
      name = e.description || sym; streamer = e['streamer-symbol'] || sym;
      if (e['is-index']) kind = 'index';
    } catch { /* indexes like SPX aren't equities; stream the plain symbol */ kind = 'index'; }
    out = { symbol: sym, streamer, name, kind };
  }
  resolveCache.set(sym, out);
  return out;
}

async function searchSymbols(q) {
  const items = (await tt(`/symbols/search/${encodeURIComponent(q)}`)).items || [];
  return items.slice(0, 20).map((i) => ({ symbol: i.symbol, name: i.description, kind: i['instrument-type'] }));
}

// ---------------- Free delayed data (Yahoo Finance) ----------------
// Used when no tastytrade login is saved: futures, stocks, indexes and crypto from Yahoo
// Finance's public chart data. No account or key. Futures are the continuous front month
// and run about 10 minutes behind, stocks about 15 seconds to 15 minutes. Only symbols
// and timeframes are sent to Yahoo; nothing from config.json.
// config.json "dataSource": "demo" switches back to generated demo data.
const YF_HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
const YF_HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', Accept: 'application/json' };
// Common futures, so search works for them and the chart title has a readable name.
const FUTURES = { // root: [name, tick size]
  ES: ['E-mini S&P 500', 0.25], MES: ['Micro E-mini S&P 500', 0.25], NQ: ['E-mini Nasdaq-100', 0.25], MNQ: ['Micro E-mini Nasdaq-100', 0.25],
  YM: ['E-mini Dow ($5)', 1], MYM: ['Micro E-mini Dow', 1], RTY: ['E-mini Russell 2000', 0.1], M2K: ['Micro E-mini Russell 2000', 0.1],
  GC: ['Gold', 0.1], MGC: ['Micro Gold', 0.1], SI: ['Silver', 0.005], SIL: ['Micro Silver', 0.005], HG: ['Copper', 0.0005], PL: ['Platinum', 0.1], PA: ['Palladium', 0.5],
  CL: ['Crude Oil WTI', 0.01], MCL: ['Micro WTI Crude Oil', 0.01], BZ: ['Brent Crude Oil', 0.01], NG: ['Natural Gas', 0.001], RB: ['RBOB Gasoline', 0.0001], HO: ['Heating Oil', 0.0001],
  ZB: ['30-Year T-Bond', 1 / 32], ZN: ['10-Year T-Note', 1 / 64], ZF: ['5-Year T-Note', 1 / 128], ZT: ['2-Year T-Note', 1 / 256],
  ZC: ['Corn', 0.25], ZS: ['Soybeans', 0.25], ZW: ['Wheat', 0.25], ZL: ['Soybean Oil', 0.01], ZM: ['Soybean Meal', 0.1], LE: ['Live Cattle', 0.025], HE: ['Lean Hogs', 0.025],
  '6E': ['Euro FX', 0.00005], '6J': ['Japanese Yen', 0.0000005], '6B': ['British Pound', 0.0001], '6A': ['Australian Dollar', 0.00005], '6C': ['Canadian Dollar', 0.00005], '6S': ['Swiss Franc', 0.00005],
  BTC: ['CME Bitcoin', 5], MBT: ['CME Micro Bitcoin', 5], ETH: ['CME Ether', 0.5],
};
const INDEXES = { SPX: '^GSPC', NDX: '^NDX', DJI: '^DJI', DJX: '^DJI', RUT: '^RUT', VIX: '^VIX', XSP: '^XSP', COMP: '^IXIC' };
const MONTH_CODES = 'FGHJKMNQUVXZ';

// App symbol -> { symbol (as the app shows it), yahoo (ticker), kind }
function yfMap(input) {
  let sym = String(input || '').trim().toUpperCase();
  if (!sym) throw new Error('empty symbol');
  const m = /^\/?([A-Z0-9]{1,4})=F$/.exec(sym); // typed the Yahoo way: NQ=F
  if (m) sym = '/' + m[1];
  if (sym.startsWith('/')) {
    let root = sym.slice(1); let note = '';
    // A specific contract like /ESZ6 or /NQH26: Yahoo only has the continuous front month, so show that.
    const c = /^([A-Z0-9]{1,3}?)([FGHJKMNQUVXZ])(\d{1,2})$/.exec(root);
    if (c && FUTURES[c[1]] && MONTH_CODES.includes(c[2])) { root = c[1]; note = '; front month only, free data has no single contracts'; }
    return { symbol: sym, yahoo: root + '=F', kind: 'future', root, note };
  }
  const cr = /^([A-Z]+)[/-](USD|USDT|EUR)$/.exec(sym);
  if (cr) return { symbol: `${cr[1]}/${cr[2]}`, yahoo: `${cr[1]}-${cr[2] === 'USDT' ? 'USD' : cr[2]}`, kind: 'crypto' };
  if (sym.startsWith('^')) return { symbol: sym, yahoo: sym, kind: 'index' };
  if (INDEXES[sym]) return { symbol: sym, yahoo: INDEXES[sym], kind: 'index' };
  return { symbol: sym, yahoo: sym.replace(/\./g, '-'), kind: 'equity' };
}

// App timeframe -> Yahoo interval and how far back it allows (Yahoo: 1m within 30 days and 8 days
// per request, 2m-30m within 60 days, 1h within 730 days). 4h is built from 1h bars.
const YF_TF = {
  '1m': { iv: '1m', sec: 60, days: 7 }, '2m': { iv: '2m', sec: 120, days: 15 }, '5m': { iv: '5m', sec: 300, days: 30 },
  '15m': { iv: '15m', sec: 900, days: 59 }, '30m': { iv: '30m', sec: 1800, days: 59 }, '1h': { iv: '60m', sec: 3600, days: 180 },
  '4h': { iv: '60m', sec: 14400, days: 365, group: 4 }, D: { iv: '1d', sec: 86400, days: 365 * 6, daily: true }, W: { iv: '1wk', sec: 604800, days: 365 * 20, daily: true },
};

const yfCache = new Map(); // url -> { at, data }
async function yfGet(pathAndQuery, maxAgeMs) {
  const hit = yfCache.get(pathAndQuery);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.data;
  let lastErr = null;
  for (const host of YF_HOSTS) {
    try {
      const r = await fetch(host + pathAndQuery, { headers: YF_HEADERS, signal: AbortSignal.timeout(12000) });
      const body = await r.json().catch(() => null);
      if (r.ok && body) {
        if (yfCache.size > 500) yfCache.clear();
        yfCache.set(pathAndQuery, { at: Date.now(), data: body });
        return body;
      }
      const msg = body?.chart?.error?.description || body?.finance?.error?.description || `HTTP ${r.status}`;
      lastErr = new Error(`Yahoo Finance: ${msg}`);
      if (r.status === 404) break; // unknown symbol: the other host says the same
    } catch (e) { lastErr = new Error(`Could not reach Yahoo Finance (${e.cause?.code || e.name || e.message}). Check your internet connection.`); }
  }
  throw lastErr;
}

// "Y-M-D" of a unix time in a time zone
const ymdFmt = new Map();
function ymd(sec, tz) {
  if (!ymdFmt.has(tz)) ymdFmt.set(tz, new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }));
  return ymdFmt.get(tz).format(new Date(sec * 1000));
}
const nyMin = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function nyMinuteOfDay(sec) { const [h, m] = nyMin.format(new Date(sec * 1000)).split(':').map(Number); return h * 60 + m; }

async function yfBars(appSymbol, tfId, opts = {}) {
  const map = yfMap(appSymbol);
  const tf = YF_TF[tfId] || YF_TF['5m'];
  const now = Math.floor(Date.now() / 1000);
  let p1 = now - tf.days * 86400;
  if (opts.since) p1 = Math.max(p1, Math.floor(Number(opts.since)) - (tf.daily ? 14 * 86400 : (tf.group ? 8 : 3) * tf.sec));
  const pre = map.kind === 'equity' && !opts.rth ? 'true' : 'false';
  const q = `/v8/finance/chart/${encodeURIComponent(map.yahoo)}?interval=${tf.iv}&period1=${p1}&period2=${now + 60}&includePrePost=${pre}&events=`;
  const body = await yfGet(q, opts.since ? 8000 : 30000);
  const res = body?.chart?.result?.[0];
  if (!res) throw new Error(`No data for ${map.symbol}`);
  const ts = res.timestamp || [], qd = res.indicators?.quote?.[0] || {};
  const tz = res.meta?.exchangeTimezoneName || 'America/New_York';
  let bars = [];
  for (let i = 0; i < ts.length; i++) {
    const o = qd.open?.[i], h = qd.high?.[i], l = qd.low?.[i], c = qd.close?.[i];
    if (c == null || o == null || !isFinite(c)) continue;
    let t = ts[i];
    // Daily and weekly bars: put them at noon UTC of their trading date, so the date reads right in any time zone.
    if (tf.daily) { const [y, mo, d] = ymd(t, tz).split('-').map(Number); t = Date.UTC(y, mo - 1, d, 12) / 1000; }
    // Intraday: Yahoo stamps the newest point with the time of the latest price (e.g. 15:05:15), not the
    // start of its bar, so it would draw as an extra bar. Put it on its bar's start time.
    else { const step = tf.group ? 3600 : tf.sec; t = Math.floor(t / step) * step; }
    const b = { time: t, open: o, high: h ?? Math.max(o, c), low: l ?? Math.min(o, c), close: c, volume: qd.volume?.[i] || 0 };
    if (!tf.daily && map.kind === 'equity') { const m = nyMinuteOfDay(ts[i]); if (m < 570 || m >= 960) b.ext = true; } // pre-market / after-hours
    bars.push(b);
  }
  // Two points for the same bar (the latest price on top of its bar, or today's daily bar twice): merge them.
  const byTime = new Map();
  for (const b of bars) {
    const cur = byTime.get(b.time);
    if (!cur) { byTime.set(b.time, b); continue; }
    if (tf.daily) { byTime.set(b.time, b); continue; }
    cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume = Math.max(cur.volume, b.volume);
  }
  bars = [...byTime.values()].sort((a, b) => a.time - b.time);
  if (opts.clean && !tf.daily && map.kind === 'equity' && pre === 'true') bars = trimExtWicks(bars);
  for (const b of bars) delete b.ext;
  if (tf.group) bars = groupBars(opts.clean ? cleanStray(bars) : bars, tf.sec, map.kind);
  return { bars, meta: res.meta || {}, map };
}

// Stray late prints (a copy of cleanPrints in public/js/util.js). 4h bars are built here from 1h bars, so a
// bad extended-hours print would be hidden inside a big 4h candle where the chart can't spot it: clean the
// 1h bars first when the chart's "Hide stray late prints" setting is on.
function cleanStray(bars) {
  const n = bars.length, W = 10, out = bars.slice();
  const med = (a) => { if (!a.length) return 0; a.sort((x, y) => x - y); return a[a.length >> 1]; };
  for (let i = 0; i < n; i++) {
    const b = bars[i], nb = [];
    for (let j = Math.max(0, i - W); j <= Math.min(n - 1, i + W); j++) if (j !== i) nb.push(bars[j]);
    if (nb.length < 6) { out[i] = { ...b }; continue; }
    const typ = Math.max(med(nb.map((x) => x.high - x.low)), Math.abs(b.close) * 0.0004), tol = 8 * typ;
    const need = Math.max(2, Math.ceil(nb.length / 4));
    const ok = (v) => { let c = 0; for (const x of nb) if (v >= Math.min(x.open, x.close) - tol && v <= Math.max(x.open, x.close) + tol && ++c >= need) return true; return false; };
    let { open, high, low, close } = b;
    const prev = i > 0 ? out[i - 1].close : null;
    if (n - 1 - i < 5) { // newest bars: keep open/close, trim only wicks far from both
      const near = (v) => ok(v) || (v >= Math.min(open, close) - tol && v <= Math.max(open, close) + tol);
      if (!near(high)) high = Math.max(open, close);
      if (!near(low)) low = Math.min(open, close);
    } else {
      if (!ok(open)) open = prev ?? close;
      if (!ok(close)) close = ok(open) ? open : prev ?? open;
      if (!ok(high)) high = Math.max(open, close);
      if (!ok(low)) low = Math.min(open, close);
    }
    high = Math.max(high, open, close); low = Math.min(low, open, close);
    out[i] = { ...b, open, high, low, close };
  }
  return out;
}

// Yahoo's pre-market / after-hours bars for stocks often carry long wicks from odd-lot or late trades
// (seen on NVDA 1h: 5-10% wicks on thin hours) that are too short for cleanStray to call stray. With the
// "Hide stray late prints" setting on, an extended-hours wick may reach at most 2 typical bar ranges
// beyond its candle body (typical = median range of the 20 bars around it).
function trimExtWicks(bars) {
  const out = bars.slice(), W = 10;
  const med = (a) => { if (!a.length) return 0; a.sort((x, y) => x - y); return a[a.length >> 1]; };
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (!b.ext) continue; // regular session
    const nb = [];
    for (let j = Math.max(0, i - W); j <= Math.min(bars.length - 1, i + W); j++) if (j !== i) nb.push(bars[j].high - bars[j].low);
    if (nb.length < 6) continue;
    const lim = 2 * Math.max(med(nb), Math.abs(b.close) * 0.0004);
    const top = Math.max(b.open, b.close), bot = Math.min(b.open, b.close);
    if (b.high > top + lim || b.low < bot - lim) out[i] = { ...b, high: Math.min(b.high, top + lim), low: Math.max(b.low, bot - lim) };
    else out[i] = { ...b };
  }
  return out;
}

// 1h bars -> 4h bars, starting at 18:00 New York for futures, 9:30 for stocks, midnight UTC for crypto.
function groupBars(bars, sec, kind) {
  const out = []; let cur = null;
  for (const b of bars) {
    let start;
    if (kind === 'crypto') start = Math.floor(b.time / sec) * sec;
    else {
      const anchor = kind === 'future' ? 18 * 60 : 9 * 60 + 30;
      const off = ((nyMinuteOfDay(b.time) - anchor) % 240 + 1440) % 240;
      start = b.time - off * 60;
    }
    if (!cur || cur.time !== start) { cur = { ...b, time: start }; out.push(cur); }
    else { cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume; }
  }
  return out;
}

function yfName(map, meta) {
  if (map.kind === 'future') return `${FUTURES[map.root]?.[0] || meta.shortName || map.root} futures (delayed${map.note || ''})`;
  return (meta.longName || meta.shortName || map.symbol) + ' (delayed)';
}

async function yfResolve(sym) {
  const map = yfMap(sym);
  let body;
  try { body = await yfGet(`/v8/finance/chart/${encodeURIComponent(map.yahoo)}?interval=1d&range=1d`, 60000); }
  catch (e) { if (/No data found|Not Found|HTTP 404/i.test(e.message)) throw new Error(`Symbol not found: ${map.symbol}`); throw e; }
  const meta = body?.chart?.result?.[0]?.meta;
  if (!meta) throw new Error(`Symbol not found: ${map.symbol}`);
  const tick = map.kind === 'future' ? FUTURES[map.root]?.[1] : undefined;
  return { symbol: map.symbol, streamer: map.symbol, name: yfName(map, meta), kind: map.kind, tick };
}

async function yfQuote(sym) {
  const map = yfMap(sym);
  const body = await yfGet(`/v8/finance/chart/${encodeURIComponent(map.yahoo)}?interval=1d&range=1d`, 15000);
  const meta = body?.chart?.result?.[0]?.meta;
  if (!meta) return { symbol: map.symbol };
  return { symbol: sym, last: meta.regularMarketPrice, prevClose: meta.previousClose ?? meta.chartPreviousClose,
    high: meta.regularMarketDayHigh, low: meta.regularMarketDayLow, volume: meta.regularMarketVolume };
}

async function yfSearch(q) {
  q = String(q || '').trim().toUpperCase().replace(/^\//, '');
  const out = [];
  for (const [root, [name]] of Object.entries(FUTURES)) {
    const rank = root === q ? 0 : root.startsWith(q) ? 1 : q.length > 1 && name.toUpperCase().split(/[\s-]+/).some((w) => w.startsWith(q)) ? 2 : -1;
    if (rank >= 0) out.push({ symbol: '/' + root, name: name + ' futures', kind: 'future', rank });
  }
  out.sort((a, b) => a.rank - b.rank).forEach((o) => delete o.rank);
  if (q.length >= 1) {
    try {
      const body = await yfGet(`/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=12&newsCount=0&listsCount=0`, 300000);
      for (const it of body?.quotes || []) {
        if (!it.symbol || /=F$/.test(it.symbol) || !['EQUITY', 'ETF', 'INDEX', 'CRYPTOCURRENCY', 'MUTUALFUND'].includes(it.quoteType)) continue;
        if (it.quoteType !== 'CRYPTOCURRENCY' && it.symbol.includes('.')) continue; // foreign listings
        const sym = it.quoteType === 'CRYPTOCURRENCY' ? it.symbol.replace('-', '/') : it.symbol;
        out.push({ symbol: sym, name: it.longname || it.shortname || '', kind: it.quoteType.toLowerCase() });
      }
    } catch { /* offline: just the futures list */ }
  }
  return out.slice(0, 20);
}

// ---------------- Public.com (optional, personal API secret key) ----------------
// With a Public.com API secret key saved (Settings, or config.json "public": { "secretKey": "..." })
// and Public chosen as the data source, stocks, ETFs, indexes and crypto come from Public's API
// (https://public.com/api/docs). Public has no futures, so futures symbols keep using the free
// Yahoo data. Read-only: only market data endpoints are called (plus the account list, because
// Public's quote endpoint needs an account id). The key never leaves this machine except to api.public.com.
function pubConfig() {
  const p = loadConfig().public || {};
  const ok = (v) => typeof v === 'string' && v.trim() && !v.startsWith('PASTE_');
  return { base: (p.apiBaseUrl || 'https://api.public.com').replace(/\/$/, ''), secret: ok(p.secretKey) ? p.secretKey.trim() : null };
}
function pubConfigured() { return !FORCE_DEMO && !!pubConfig().secret; }
// Which source to use: 'auto' (tastytrade if logged in, else Public if a key is saved, else free), or a fixed one.
function preferredSource() {
  const v = String(loadConfig().preferredSource || 'auto').toLowerCase();
  return ['tastytrade', 'public', 'free'].includes(v) ? v : 'auto';
}
function usePublic() {
  const pref = preferredSource();
  return pubConfigured() && (pref === 'public' || (pref === 'auto' && !isConfigured()));
}

let pubAccess = { token: null, exp: 0 };
let pubAccount = null;
let pubError = null;
const PUB_TOKEN_MINUTES = 60;

async function pubToken() {
  if (pubAccess.token && Date.now() < pubAccess.exp) return pubAccess.token;
  const c = pubConfig();
  if (!c.secret) throw new Error('Public.com API key is not configured');
  let r;
  try {
    r = await fetch(`${c.base}/userapiauthservice/personal/access-tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify({ secret: c.secret, validityInMinutes: PUB_TOKEN_MINUTES }),
      signal: AbortSignal.timeout(12000),
    });
  } catch (e) { throw new Error(`Could not reach Public.com (${e.cause?.code || e.name || e.message}). Check your internet connection.`); }
  const body = await r.json().catch(() => ({}));
  if (!r.ok || !body.accessToken) {
    throw new Error(`Public.com key was not accepted (${r.status}): ${body.message || body.error || JSON.stringify(body).slice(0, 200)}`);
  }
  pubAccess = { token: body.accessToken, exp: Date.now() + (PUB_TOKEN_MINUTES - 5) * 60000 };
  return pubAccess.token;
}

async function pub(pathname, { method = 'GET', body, retry = true } = {}) {
  const c = pubConfig();
  const token = await pubToken();
  let r;
  try {
    r = await fetch(c.base + pathname, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': USER_AGENT, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) { throw new Error(`Could not reach Public.com (${e.cause?.code || e.name || e.message}).`); }
  if (r.status === 401 && retry) { pubAccess = { token: null, exp: 0 }; return pub(pathname, { method, body, retry: false }); }
  const out = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(`Public.com ${r.status}: ${out.message || out.error || JSON.stringify(out).slice(0, 200)}`);
    err.status = r.status;
    throw err;
  }
  return out;
}

async function pubAccountId() {
  if (pubAccount) return pubAccount;
  const out = await pub('/userapigateway/trading/account');
  const acct = (out.accounts || []).find((a) => a.accountType === 'BROKERAGE') || (out.accounts || [])[0];
  if (!acct?.accountId) throw new Error('Public.com: no account found for this API key');
  pubAccount = acct.accountId;
  return pubAccount;
}

// App symbol -> Public instrument. Futures aren't on Public: null (use Yahoo for those).
const PUB_INDEXES = new Set(['SPX', 'NDX', 'DJI', 'DJX', 'RUT', 'VIX', 'XSP', 'COMP']);
function pubMap(input) {
  const sym = String(input || '').trim().toUpperCase();
  if (!sym) throw new Error('empty symbol');
  if (sym.startsWith('/') || /=F$/.test(sym)) return null;
  const cr = /^([A-Z0-9]+)[/-](USD|USDT)$/.exec(sym);
  if (cr) return { symbol: `${cr[1]}/USD`, pub: cr[1], type: 'CRYPTO', kind: 'crypto' };
  if (sym.startsWith('^')) return { symbol: sym, pub: sym.slice(1), type: 'INDEX', kind: 'index' };
  if (PUB_INDEXES.has(sym)) return { symbol: sym, pub: sym, type: 'INDEX', kind: 'index' };
  return { symbol: sym, pub: sym, type: 'EQUITY', kind: 'equity' };
}

// App timeframe -> Public bar size and the periods to ask for, longest first (a shorter one is
// tried when Public refuses a combination). group: build the bars from smaller ones.
const PUB_TF = {
// Public's limits (checked 2026-12-16, confirmed by Public): 1m only today (DAY); 5m-30m the last WEEK;
// 1h the last MONTH. Overnight bars (ALL_SESSIONS) only on DAY and WEEK. So intraday charts take the
// most recent bars from Public (recent: DAY or WEEK, with overnight), the bars saved from earlier runs
// (see the bar cache below), and older history from the free Yahoo data (see pubBars).
// keepDays: how long the bar cache keeps bars of this size.
  '1m': { agg: 'ONE_MINUTE', sec: 60, periods: ['DAY'], recent: 'DAY', keepDays: 30 },
  '2m': { agg: 'ONE_MINUTE', sec: 120, periods: ['DAY'], group: 'fixed', recent: 'DAY', keepDays: 30 },
  '5m': { agg: 'FIVE_MINUTES', sec: 300, periods: ['WEEK', 'DAY'], recent: 'WEEK', keepDays: 365 },
  '15m': { agg: 'FIFTEEN_MINUTES', sec: 900, periods: ['WEEK', 'DAY'], recent: 'WEEK', keepDays: 730 },
  '30m': { agg: 'THIRTY_MINUTES', sec: 1800, periods: ['WEEK', 'DAY'], recent: 'WEEK', keepDays: 730 },
  '1h': { agg: 'ONE_HOUR', sec: 3600, periods: ['MONTH', 'WEEK', 'DAY'], recent: 'WEEK', keepDays: 1825 },
  '4h': { agg: 'ONE_HOUR', sec: 14400, periods: ['MONTH', 'WEEK', 'DAY'], group: 'session', recent: 'WEEK', keepDays: 1825 },
  D: { agg: 'ONE_DAY', sec: 86400, periods: ['FIVE_YEARS', 'YEAR'], daily: true, poll: 'MONTH' },
  W: { agg: 'ONE_WEEK', sec: 604800, periods: ['TEN_YEARS', 'FIVE_YEARS', 'YEAR'], daily: true, poll: 'YEAR' },
};
const pubGood = new Map(); // "type|agg" -> period that worked

// Public's bar timestamps are ISO strings. With a zone (Z / +hh:mm) they're exact. Without one, the
// zone is worked out from the bars: if the regular session starts at 09:30 they are New York time.
const nyParts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
function nyToUnix(y, mo, d, h, mi, s) {
  const want = Date.UTC(y, mo - 1, d, h, mi, s);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const p = Object.fromEntries(nyParts.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    const seen = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
    t += want - seen;
  }
  return Math.floor(t / 1000);
}
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
function pubTime(ts, naiveNy) {
  if (typeof ts === 'number') return ts > 1e11 ? Math.floor(ts / 1000) : ts;
  const m = ISO_RE.exec(String(ts || '').trim());
  if (!m) { const t = Date.parse(ts); return isFinite(t) ? Math.floor(t / 1000) : NaN; }
  if (m[7]) return Math.floor(Date.parse(ts) / 1000);
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4] || 0, m[5] || 0, m[6] || 0].map(Number);
  return naiveNy ? nyToUnix(y, mo, d, h, mi, s) : Date.UTC(y, mo - 1, d, h, mi, s) / 1000;
}
function pubDate(ts) { // trading date "Y-M-D" of a daily bar
  const m = ISO_RE.exec(String(ts || '').trim());
  if (m && !m[7]) return `${m[1]}-${m[2]}-${m[3]}`;
  const t = typeof ts === 'number' ? pubTime(ts) : Math.floor(Date.parse(ts) / 1000);
  return ymd(t, 'America/New_York');
}

async function pubFetchBars(map, tf, rth, polling, only) {
  // ALL_SESSIONS adds the overnight session (8 PM to 4 AM New York) that tastytrade also shows.
  const toggle = rth ? 'REGULAR_HOURS' : 'ALL_SESSIONS';
  const key = `${map.type}|${tf.agg}|${tf.periods.join()}`;
  let periods = only ? [only] : polling ? [tf.poll || 'DAY'] : tf.periods;
  if (!polling && !only && pubGood.has(key)) periods = tf.periods.slice(Math.max(0, tf.periods.indexOf(pubGood.get(key))));
  let lastErr = null;
  for (const period of periods) {
    const q = map.type === 'EQUITY' ? `?tradingSessionToggle=${toggle}` : '';
    try {
      const out = await pub(`/userapigateway/historicdata/${map.type}/${encodeURIComponent(map.pub)}/${period}/${tf.agg}${q}`);
      if (!polling && !only) pubGood.set(key, period);
      return out;
    } catch (e) {
      lastErr = e;
      if (!(e.status >= 400 && e.status < 500) || e.status === 401 || e.status === 403 || e.status === 429) break;
    }
  }
  throw lastErr || new Error('Public.com: no bars');
}

// ---- Public bar cache ----
// Public only serves a day or a week of small bars, so every intraday bar the app gets from Public is
// also saved on this computer (cache/public/, one file per symbol, bar size and session setting), and
// charts get those older bars back later. History (with overnight bars) grows for the symbols you chart
// while the app runs. Delete the cache folder to reset it.
const CACHE_DIR = path.join(ROOT, 'cache', 'public');
const barCache = new Map(); // key -> { bars: Map(time -> bar), dirty, savedAt }
function cacheFile(key) { return path.join(CACHE_DIR, key.replace(/[^A-Za-z0-9_.-]/g, '_') + '.json'); }
function cacheGet(key) {
  let c = barCache.get(key);
  if (!c) {
    c = { bars: new Map(), dirty: false, savedAt: 0 };
    try {
      for (const [t, o, h, l, cl, v] of JSON.parse(fs.readFileSync(cacheFile(key), 'utf8'))) c.bars.set(t, { time: t, open: o, high: h, low: l, close: cl, volume: v });
    } catch { /* no cache yet */ }
    barCache.set(key, c);
  }
  return c;
}
function cachePut(key, bars, keepDays) {
  const c = cacheGet(key);
  for (const b of bars) c.bars.set(b.time, { ...b });
  const cut = Date.now() / 1000 - keepDays * 86400;
  for (const t of c.bars.keys()) if (t < cut) c.bars.delete(t);
  c.dirty = true;
  if (Date.now() - c.savedAt > 60000) cacheSave(key);
}
function cacheSave(key, sync = false) {
  const c = barCache.get(key);
  if (!c || !c.dirty) return;
  c.dirty = false; c.savedAt = Date.now();
  const rows = [...c.bars.values()].sort((a, b) => a.time - b.time).map((b) => [b.time, b.open, b.high, b.low, b.close, b.volume]);
  if (sync) { try { fs.mkdirSync(CACHE_DIR, { recursive: true }); fs.writeFileSync(cacheFile(key), JSON.stringify(rows)); } catch { /* ignore */ } return; }
  fs.mkdir(CACHE_DIR, { recursive: true }, (err) => {
    if (err) return;
    const file = cacheFile(key), tmp = file + '.tmp';
    fs.writeFile(tmp, JSON.stringify(rows), (e) => { if (!e) fs.rename(tmp, file, () => {}); });
  });
}
function cacheSaveAll(sync = false) { for (const key of barCache.keys()) cacheSave(key, sync); }
setInterval(cacheSaveAll, 60000).unref();

async function pubBars(appSymbol, tfId, opts = {}) {
  const map = pubMap(appSymbol);
  if (!map) return (await yfBars(appSymbol, tfId, opts)).bars; // futures: free data
  const tf = PUB_TF[tfId] || PUB_TF['5m'];
  const rth = !!opts.rth && map.kind === 'equity';
  const polling = !!opts.since;
  // Intraday: the most recent bars (with pre-market, after-hours and overnight) from Public, then the
  // bars cached from earlier runs, then the free Yahoo data, which has weeks of history. Without Yahoo,
  // as much as Public gives.
  let out, history = null;
  if (!tf.daily && !polling) {
    const [today, hist] = await Promise.all([
      pubFetchBars(map, tf, rth, false, tf.recent).catch(() => (tf.recent !== 'DAY' ? pubFetchBars(map, tf, rth, false, 'DAY').catch(() => null) : null)),
      yfBars(appSymbol, tfId, { rth: opts.rth, clean: opts.clean }).then((r) => r.bars).catch(() => null),
    ]);
    if (today && hist?.length) { out = today; history = hist; }
    else out = await pubFetchBars(map, tf, rth, false);
  } else out = await pubFetchBars(map, tf, rth, polling);
  const sessions = rth ? ['regularMarket'] : ['preMarketOvernight', 'preMarket', 'regularMarket', 'afterMarket', 'postMarketOvernight'];
  const raw = [];
  for (const s of sessions) for (const b of out?.[s]?.bars || []) raw.push(b);
  // zone of naive timestamps: New York if a regular-session bar starts at 09:30
  const naiveNy = (out?.regularMarket?.bars || []).some((b) => /[T ]09:30(:00)?(\.0+)?$/.test(String(b.timestamp)));
  let bars = [];
  for (const b of raw) {
    const o = Number(b.open), h = Number(b.high), l = Number(b.low), c = Number(b.close);
    if (!isFinite(o) || !isFinite(c) || c <= 0) continue;
    let t;
    if (tf.daily) { const [y, mo, d] = pubDate(b.timestamp).split('-').map(Number); t = Date.UTC(y, mo - 1, d, 12) / 1000; }
    else t = pubTime(b.timestamp, naiveNy);
    if (!isFinite(t)) continue;
    bars.push({ time: t, open: o, high: isFinite(h) ? h : Math.max(o, c), low: isFinite(l) ? l : Math.min(o, c), close: c, volume: Number(b.volume) || 0 });
  }
  const byTime = new Map();
  for (const b of bars) {
    const cur = byTime.get(b.time);
    if (!cur) byTime.set(b.time, b);
    else { cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume; }
  }
  bars = [...byTime.values()].sort((a, b) => a.time - b.time);
  if (!tf.daily && bars.length) {
    const key = `${map.type}_${map.pub}_${tf.agg}_${rth ? 'rth' : 'all'}`;
    // the newest bar may still be forming: cache everything but it
    cachePut(key, bars.slice(0, -1), tf.keepDays);
    if (!polling) {
      const first = bars[0].time;
      bars = [...cacheGet(key).bars.values()].filter((b) => b.time < first).sort((a, b) => a.time - b.time).concat(bars);
    }
  }
  if (tf.group === 'session') bars = groupBars(opts.clean ? cleanStray(bars) : bars, tf.sec, map.kind);
  else if (tf.group === 'fixed') {
    const g = []; let cur = null;
    for (const b of bars) {
      const start = Math.floor(b.time / tf.sec) * tf.sec;
      if (!cur || cur.time !== start) { cur = { ...b, time: start }; g.push(cur); }
      else { cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume; }
    }
    bars = g;
  }
  if (history) {
    const first = bars.length ? bars[0].time : Infinity;
    bars = history.filter((b) => b.time < first).concat(bars);
  }
  if (opts.since) { const s = Number(opts.since) - (tf.daily ? 14 * 86400 : 3 * tf.sec); bars = bars.filter((b) => b.time >= s); }
  return bars;
}

const pubNames = new Map();
async function pubResolve(sym) {
  const map = pubMap(sym);
  if (!map) return yfResolve(sym); // futures: free data
  const q = (await pubQuotes([map.symbol]))[0];
  if (!q || q.last == null) throw new Error(`Symbol not found on Public.com: ${map.symbol}`);
  // Public's API has no company names, so take the name from Yahoo's search data when it can be reached.
  let name = pubNames.get(map.symbol);
  if (!name) {
    try { const y = await yfResolve(map.symbol); name = y.name.replace(/\s*\(delayed[^)]*\)$/, ''); } catch { name = map.symbol; }
    pubNames.set(map.symbol, name);
  }
  return { symbol: map.symbol, streamer: map.symbol, name, kind: map.kind };
}

// Quotes for many symbols in one request. Futures come from Yahoo.
async function pubQuotes(syms) {
  const maps = syms.map((s) => { try { return [s, pubMap(s)]; } catch { return [s, null]; } });
  const fromPub = maps.filter(([, m]) => m);
  const out = new Map();
  if (fromPub.length) {
    const acct = await pubAccountId();
    for (let i = 0; i < fromPub.length; i += 50) {
      const part = fromPub.slice(i, i + 50);
      const res = await pub(`/userapigateway/marketdata/${encodeURIComponent(acct)}/quotes`, {
        method: 'POST', body: { instruments: part.map(([, m]) => ({ symbol: m.pub, type: m.type })) },
      });
      for (const q of res.quotes || []) {
        const hit = part.find(([, m]) => m.pub === q.instrument?.symbol && m.type === q.instrument?.type)
          || part.find(([, m]) => m.pub === q.instrument?.symbol);
        if (!hit || (q.outcome && q.outcome !== 'SUCCESS')) continue;
        const n = (v) => (v == null || v === '' ? undefined : Number(v));
        out.set(hit[0], { symbol: hit[0], last: n(q.last), bid: n(q.bid), ask: n(q.ask), volume: n(q.volume), prevClose: n(q.previousClose) });
      }
    }
  }
  const rest = maps.filter(([, m]) => !m).map(([s]) => s);
  for (const s of rest) out.set(s, await yfQuote(s).catch(() => ({ symbol: s })));
  return syms.map((s) => out.get(s) || { symbol: s });
}

// ---------------- Expected move: implied volatility ----------------
// The Expected Move indicator asks for the market's implied volatility (IV) of a symbol:
//  - tastytrade login: the ATM IV of every listed option expiration (market metrics). Futures use the
//    futures options when tastytrade has them, else a matching ETF (/ES -> SPY ...).
//  - free data: Cboe volatility indexes from Yahoo (VIX family for the S&P 500, VXN Nasdaq, RVX Russell,
//    VXD Dow, GVZ gold, OVX oil), else the symbol's 20-day historical volatility.
// Answer: { source, label, expirations: [{ date, iv }], terms: [{ days, iv }], earnings? } with iv as a fraction (0.16 = 16%).
// earnings (tastytrade only): the next earnings report date, so the chart can mark it inside the range.
const EM_PROXY = { ES: 'SPY', MES: 'SPY', NQ: 'QQQ', MNQ: 'QQQ', RTY: 'IWM', M2K: 'IWM', YM: 'DIA', MYM: 'DIA',
  GC: 'GLD', MGC: 'GLD', SI: 'SLV', SIL: 'SLV', CL: 'USO', MCL: 'USO', NG: 'UNG', ZB: 'TLT', ZN: 'IEF', HG: 'CPER' };
const SPX_TERM = [['^VIX1D', 1], ['^VIX9D', 9], ['^VIX', 30], ['^VIX3M', 93], ['^VIX6M', 183], ['^VIX1Y', 365]];
const EM_VOLIDX = [
  [['ES', 'MES', 'SPY', 'SPX', 'XSP', '^GSPC', 'VOO', 'IVV', 'SPXW'], SPX_TERM, 'Cboe VIX indexes'],
  [['NQ', 'MNQ', 'QQQ', 'NDX', '^NDX', 'QQQM'], [['^VXN', 30]], 'Cboe VXN'],
  [['RTY', 'M2K', 'IWM', 'RUT', '^RUT'], [['^RVX', 30]], 'Cboe RVX'],
  [['YM', 'MYM', 'DIA', 'DJI', '^DJI'], [['^VXD', 30]], 'Cboe VXD'],
  [['GC', 'MGC', 'GLD', 'IAU'], [['^GVZ', 30]], 'Cboe GVZ'],
  [['CL', 'MCL', 'USO'], [['^OVX', 30]], 'Cboe OVX'],
];
const emCache = new Map(); // symbol -> { at, data }

async function ttExpectedMove(sym) {
  const root = sym.startsWith('/') ? (/^\/([A-Z0-9]{1,3}?)[FGHJKMNQUVXZ]\d{1,2}$/.exec(sym)?.[1] || sym.slice(1)) : null;
  const tries = root ? ['/' + root, EM_PROXY[root]].filter(Boolean) : [sym];
  for (const s of tries) {
    let it;
    try { it = ((await tt(`/market-metrics?symbols=${encodeURIComponent(s)}`)).items || [])[0]; } catch { continue; }
    if (!it) continue;
    const today = ymd(Math.floor(Date.now() / 1000), 'America/New_York');
    const byDate = new Map(); // several option series on one date (e.g. SPX and SPXW): keep the lowest IV
    for (const e of it['option-expiration-implied-volatilities'] || []) {
      const iv = Number(e['implied-volatility']), date = e['expiration-date'];
      if (!(iv > 0) || !date || date < today) continue;
      if (!byDate.has(date) || iv < byDate.get(date)) byDate.set(date, iv);
    }
    const expirations = [...byDate].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, iv]) => ({ date, iv }));
    const ivx = Number(it['implied-volatility-index']);
    if (!expirations.length && !(ivx > 0)) continue;
    const via = s === sym || s === '/' + root ? '' : ` (${s} options)`;
    // next earnings report (stocks): { date, when: 'BTO' before the open | 'AMC' after the close, estimated }
    const er = it.earnings, erDate = er?.['expected-report-date'];
    const earnings = !root && erDate && erDate >= today ? { date: erDate, when: er['time-of-day'] || null, estimated: !!er.estimated } : null;
    return { source: 'tastytrade', label: `tastytrade IV${via}`, expirations, terms: ivx > 0 ? [{ days: 30, iv: ivx }] : [], earnings };
  }
  return null;
}

async function yfLast(yahooSym) {
  const body = await yfGet(`/v8/finance/chart/${encodeURIComponent(yahooSym)}?interval=1d&range=5d`, 5 * 60000);
  const meta = body?.chart?.result?.[0]?.meta;
  return Number(meta?.regularMarketPrice) || null;
}
async function freeExpectedMove(sym) {
  const map = yfMap(sym);
  const key = map.kind === 'future' ? map.root : map.symbol;
  const grp = EM_VOLIDX.find(([keys]) => keys.includes(key));
  if (grp) {
    const terms = [];
    await Promise.all(grp[1].map(async ([idx, days]) => {
      const v = await yfLast(idx).catch(() => null);
      if (v > 0) terms.push({ days, iv: v / 100 });
    }));
    if (terms.length) return { source: 'volindex', label: `${grp[2]} (delayed)`, expirations: [], terms: terms.sort((a, b) => a.days - b.days) };
  }
  // historical volatility: annualized standard deviation of the last 20 daily log returns
  const body = await yfGet(`/v8/finance/chart/${encodeURIComponent(map.yahoo)}?interval=1d&range=3mo`, 30 * 60000);
  const closes = (body?.chart?.result?.[0]?.indicators?.quote?.[0]?.close || []).filter((c) => c > 0);
  const r = []; for (let i = Math.max(1, closes.length - 20); i < closes.length; i++) r.push(Math.log(closes[i] / closes[i - 1]));
  if (r.length < 10) return null;
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
  const annual = map.kind === 'crypto' ? 365 : 252;
  return { source: 'hv', label: '20-day historical volatility (no options data)', expirations: [], terms: [{ days: 30, iv: sd * Math.sqrt(annual) }] };
}

async function expectedMove(sym) {
  sym = String(sym || '').trim().toUpperCase();
  if (!sym) throw new Error('empty symbol');
  const hit = emCache.get(sym);
  if (hit && Date.now() - hit.at < 5 * 60000) return hit.data;
  let out = null;
  if (isConfigured() && !lastError) out = await ttExpectedMove(sym).catch(() => null);
  if (!out && !FORCE_DEMO && dataSource() !== 'demo') out = await freeExpectedMove(sym).catch(() => null);
  out ||= { source: 'none', label: '', expirations: [], terms: [] };
  if (emCache.size > 200) emCache.clear();
  emCache.set(sym, { at: Date.now(), data: out });
  return out;
}

function dataSource() { return String(loadConfig().dataSource || 'free').toLowerCase() === 'demo' ? 'demo' : 'free'; }

// ---------------- HTTP ----------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function serveFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = ''; req.on('data', (c) => { s += c; if (s.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch (e) { reject(e); } });
  });
}
// Only accept state-changing requests from this app's own page (blocks other websites from poking the local server).
function sameOrigin(req) {
  const host = req.headers.host || '';
  const origin = req.headers.origin;
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return false;
  return !origin || origin === `http://${host}`;
}

// ---------------------------------------------------------------------------
// Update notice
// ---------------------------------------------------------------------------
// A release zip contains a VERSION file (written by .github/workflows/release.yml).
// The page asks /api/version, which compares it with the newest GitHub release and
// shows "Update available" in the status bar. It only reads the public release
// number; nothing about you (and nothing from config.json) is sent. A git clone has
// no VERSION file and skips the check. Turn it off with --no-update-check or
// CHARTS_NO_UPDATE_CHECK=1.
const UPDATE_REPO = 'trader-larry/desktop-charts';
const UPDATE_CHECK = !process.argv.includes('--no-update-check')
  && !/^(1|true|yes|on)$/i.test(process.env.CHARTS_NO_UPDATE_CHECK || '');
const UPDATE_CHECK_MS = 12 * 3600 * 1000;
let update = { at: 0, latest: null, url: null, pending: null };

function currentVersion() {
  try { return fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim() || null; } catch { return null; }
}
// 'v1.10.2' -> [1, 10, 2]. Anything that isn't a plain number counts as 0.
function versionKey(v) {
  const parts = String(v).trim().replace(/^v/i, '').split('-')[0].split('.').map((x) => (/^\d+$/.test(x) ? Number(x) : 0));
  while (parts.length < 3) parts.push(0);
  return parts;
}
function isNewer(a, b) {
  const x = versionKey(a), y = versionKey(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}
// Newest published release on GitHub, asked at most every 12 hours (also after a
// failure, so an offline computer isn't retried on every page load).
async function latestRelease() {
  if (Date.now() - update.at < UPDATE_CHECK_MS) return update;
  if (!update.pending) {
    update.at = Date.now();
    update.pending = (async () => {
      try {
        const r = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'desktop-charts-update-check' },
          signal: AbortSignal.timeout(8000),
        });
        if (r.ok) {
          const rel = await r.json();
          update.latest = String(rel.tag_name || '').trim() || null;
          update.url = rel.html_url || `https://github.com/${UPDATE_REPO}/releases/latest`;
        }
      } catch { /* offline, rate-limited or no release yet: just show nothing */ }
      update.pending = null;
    })();
  }
  await update.pending;
  return update;
}
async function versionInfo() {
  const current = currentVersion();
  const out = { current, latest: null, url: null, update: false };
  if (!current || !UPDATE_CHECK) return out;
  const { latest, url } = await latestRelease();
  return { ...out, latest, url, update: !!latest && isNewer(latest, current) };
}

// ---------------- Range breakout scanner ----------------
// Daily bars for the scanner: Public.com when it is the data source, else free Yahoo data (stocks up to
// 15 minutes delayed, which is fine for daily closes). A few symbols at a time, to be gentle with the APIs.
async function scanBars(syms, days) {
  const since = Math.floor(Date.now() / 1000) - Math.min(400, Math.max(30, days)) * 86400;
  const bars = {}, errors = {};
  const one = async (s) => {
    try {
      let b;
      if (usePublic()) b = await pubBars(s, 'D', { since });
      else { const r = await yfBars(s, 'D', { since, rth: true }); b = withTodayFromMeta(r.bars, r.meta); }
      b = b.filter((x) => x.time >= since);
      bars[s] = b.map((x) => ({ time: x.time, open: x.open, high: x.high, low: x.low, close: x.close, volume: x.volume }));
    } catch (e) { errors[s] = e.message; }
  };
  for (let i = 0; i < syms.length; i += 6) await Promise.all(syms.slice(i, i + 6).map(one));
  return { source: usePublic() ? 'Public.com' : 'Yahoo Finance (delayed)', bars, errors };
}

// Yahoo's daily series can lag the quote: after the close the day's bar is sometimes missing (its entry
// has no prices yet) or still holds an earlier price. The chart meta always has the latest regular-session
// price, high, low and volume, so fill in or append today's bar from it.
function withTodayFromMeta(bars, meta) {
  const px = Number(meta?.regularMarketPrice), t = Number(meta?.regularMarketTime);
  if (!(px > 0) || !(t > 0)) return bars;
  const tz = meta.exchangeTimezoneName || 'America/New_York';
  const [y, mo, d] = ymd(t, tz).split('-').map(Number);
  const day = Date.UTC(y, mo - 1, d, 12) / 1000;
  const hi = Number(meta.regularMarketDayHigh), lo = Number(meta.regularMarketDayLow), vol = Number(meta.regularMarketVolume);
  const out = bars.slice(); const last = out[out.length - 1];
  if (last && last.time === day) {
    out[out.length - 1] = { ...last, close: px, high: Math.max(last.high, px, hi > 0 ? hi : px), low: Math.min(last.low, px, lo > 0 ? lo : px), volume: Math.max(last.volume || 0, vol > 0 ? vol : 0) };
  } else if (!last || last.time < day) {
    const open = last ? last.close : px;
    out.push({ time: day, open, high: Math.max(open, px, hi > 0 ? hi : px), low: Math.min(open, px, lo > 0 ? lo : px), close: px, volume: vol > 0 ? vol : 0 });
  }
  return out;
}

// tastytrade watchlists: your own ("/watchlists") and tastytrade's ready-made lists ("/public-watchlists",
// e.g. tasty IVR, tasty Earnings). Only stocks, ETFs, indexes, futures and crypto are kept (no options).
const SCAN_TYPES = ['Equity', 'Future', 'Cryptocurrency', 'Index'];
function wlSymbols(entries) {
  const out = [];
  for (const e of entries || []) {
    const sym = String(e.symbol || '').trim().toUpperCase();
    const type = e['instrument-type'] || 'Equity';
    if (!sym || /\s/.test(sym) || (type && !SCAN_TYPES.includes(type))) continue;
    if (!out.includes(sym)) out.push(sym);
  }
  return out;
}
async function ttWatchlists() {
  const [mine, pub] = await Promise.all([
    tt('/watchlists').then((d) => d.items || []).catch(() => []),
    tt('/public-watchlists?counts-only=true').then((d) => d.items || []).catch(() => []),
  ]);
  return {
    mine: mine.map((w) => ({ name: w.name, count: wlSymbols(w['watchlist-entries']).length })),
    public: pub.map((w) => ({ name: w.name, count: w['total-count'] ?? w.count ?? ((w['watchlist-entries'] || []).length || null) })),
  };
}
async function ttWatchlist(name, isPublic) {
  const d = await tt(`/${isPublic ? 'public-watchlists' : 'watchlists'}/${encodeURIComponent(name)}`);
  return { name: d.name || name, symbols: wlSymbols(d['watchlist-entries']) };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) { res.writeHead(403); return res.end(); }

    if (p === '/api/status') {
      const configured = isConfigured();
      let level = null;
      if (configured) {
        try { level = (await getQuoteToken()).level; lastError = null; } catch (e) { lastError = e.message; }
      }
      const fallback = FORCE_DEMO || dataSource() === 'demo' ? 'demo' : 'free';
      const preferred = preferredSource();
      const publicConfigured = pubConfigured();
      let mode = configured && !lastError ? 'live' : fallback;
      if (usePublic()) {
        try { await pubAccountId(); pubError = null; mode = 'public'; } catch (e) { pubError = e.message; mode = fallback; }
      } else if (preferred === 'free' && !FORCE_DEMO) mode = fallback;
      else if (preferred === 'public' && !publicConfigured && !FORCE_DEMO) mode = fallback;
      return send(res, 200, { mode, configured, forcedDemo: FORCE_DEMO, level, error: lastError, preferred, publicConfigured, publicError: usePublic() ? pubError : null });
    }
    if (p === '/api/public/bars') {
      if (!pubConfigured()) return send(res, 400, { error: 'Public.com is not configured' });
      const bars = await pubBars(url.searchParams.get('symbol'), url.searchParams.get('tf'), { since: url.searchParams.get('since'), rth: url.searchParams.get('rth') === '1', clean: url.searchParams.get('clean') === '1' });
      return send(res, 200, { bars });
    }
    if (p === '/api/public/resolve') {
      if (!pubConfigured()) return send(res, 400, { error: 'Public.com is not configured' });
      return send(res, 200, await pubResolve(url.searchParams.get('symbol')));
    }
    // Diagnostic: what Public returns for every bar size and period (open in the browser, share the result).
    if (p === '/api/public/probe') {
      if (!pubConfigured()) return send(res, 400, { error: 'Public.com is not configured' });
      const map = pubMap(url.searchParams.get('symbol') || 'SPY');
      if (!map) return send(res, 400, { error: 'futures are not on Public' });
      const aggs = ['ONE_MINUTE', 'FIVE_MINUTES', 'FIFTEEN_MINUTES', 'THIRTY_MINUTES', 'ONE_HOUR', 'ONE_DAY'];
      const periods = ['DAY', 'WEEK', 'MONTH', 'QUARTER', 'HALF_YEAR', 'YEAR'];
      const out = [];
      for (const agg of aggs) for (const period of periods) {
        const row = { agg, period };
        try {
          const r = await pub(`/userapigateway/historicdata/${map.type}/${encodeURIComponent(map.pub)}/${period}/${agg}`);
          for (const k of ['preMarket', 'regularMarket', 'afterMarket']) {
            const b = r?.[k]?.bars || [];
            row[k] = b.length ? `${b.length} bars ${b[0].timestamp} .. ${b[b.length - 1].timestamp}` : '0';
          }
        } catch (e) { row.error = e.message.slice(0, 160); }
        out.push(row);
        await new Promise((ok) => setTimeout(ok, 250));
      }
      const text = `Public.com bars for ${map.symbol}\n\n` + out.map((r) => `${r.agg.padEnd(16)} ${r.period.padEnd(10)} ${r.error ? 'ERROR ' + r.error
        : `pre: ${r.preMarket}\n${''.padEnd(28)}regular: ${r.regularMarket}\n${''.padEnd(28)}after: ${r.afterMarket}`}`).join('\n');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(text);
    }
    if (p === '/api/public/search') return send(res, 200, await yfSearch(url.searchParams.get('q')));
    if (p === '/api/public/quotes') {
      if (!pubConfigured()) return send(res, 400, { error: 'Public.com is not configured' });
      const syms = (url.searchParams.get('symbols') || '').split(',').filter(Boolean).slice(0, 100);
      return send(res, 200, await pubQuotes(syms));
    }
    if (p === '/api/free/bars') {
      const out = await yfBars(url.searchParams.get('symbol'), url.searchParams.get('tf'), { since: url.searchParams.get('since'), rth: url.searchParams.get('rth') === '1', clean: url.searchParams.get('clean') === '1' });
      return send(res, 200, { bars: out.bars });
    }
    if (p === '/api/free/resolve') return send(res, 200, await yfResolve(url.searchParams.get('symbol')));
    if (p === '/api/free/search') return send(res, 200, await yfSearch(url.searchParams.get('q')));
    if (p === '/api/free/quotes') {
      const syms = (url.searchParams.get('symbols') || '').split(',').filter(Boolean).slice(0, 100);
      const out = [];
      for (let i = 0; i < syms.length; i += 6) { // a few at a time, to be gentle with Yahoo
        out.push(...await Promise.all(syms.slice(i, i + 6).map((s) => yfQuote(s).catch(() => ({ symbol: s })))));
      }
      return send(res, 200, out);
    }
    // Range breakout scanner: daily bars for many symbols at once, and tastytrade watchlists to scan.
    if (p === '/api/scan/bars') {
      const syms = (url.searchParams.get('symbols') || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean).slice(0, 60);
      return send(res, 200, await scanBars(syms, Number(url.searchParams.get('days')) || 150));
    }
    if (p === '/api/tt/watchlists') {
      if (!isConfigured()) return send(res, 400, { error: 'tastytrade is not connected' });
      return send(res, 200, await ttWatchlists());
    }
    if (p === '/api/tt/watchlist') {
      if (!isConfigured()) return send(res, 400, { error: 'tastytrade is not connected' });
      return send(res, 200, await ttWatchlist(url.searchParams.get('name') || '', url.searchParams.get('public') === '1'));
    }
    if (p === '/api/version') return send(res, 200, await versionInfo());
    if (p === '/api/expected-move') return send(res, 200, await expectedMove(url.searchParams.get('symbol')));
    if (p === '/api/quote-token') {
      if (!isConfigured()) return send(res, 400, { error: 'not configured' });
      return send(res, 200, await getQuoteToken(url.searchParams.has('refresh')));
    }
    if (p === '/api/resolve') {
      if (!isConfigured()) return send(res, 400, { error: 'not configured' });
      return send(res, 200, await resolveSymbol(url.searchParams.get('symbol')));
    }
    if (p === '/api/search') {
      if (!isConfigured()) return send(res, 200, []);
      return send(res, 200, await searchSymbols(url.searchParams.get('q') || ''));
    }
    if (p === '/api/config' && req.method === 'POST') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'forbidden' });
      const body = await readBody(req);
      const cfg = loadConfig();
      // Public.com key and the preferred data source
      if (body.preferred !== undefined || body.publicSecret !== undefined || body.clearPublic) {
        if (body.preferred !== undefined) cfg.preferredSource = ['tastytrade', 'public', 'free'].includes(body.preferred) ? body.preferred : 'auto';
        cfg.public = cfg.public || {};
        if (body.clearPublic) delete cfg.public.secretKey;
        else if (body.publicSecret) cfg.public.secretKey = String(body.publicSecret).trim();
        if (!Object.keys(cfg.public).length) delete cfg.public;
        saveConfig(cfg);
        pubAccess = { token: null, exp: 0 }; pubAccount = null; pubError = null;
        if (usePublic()) {
          try { await pubAccountId(); } catch (e) { pubError = e.message; return send(res, 200, { ok: false, error: e.message }); }
        }
        return send(res, 200, { ok: true });
      }
      cfg.tastytrade = cfg.tastytrade || {};
      if (body.clear) { delete cfg.tastytrade.clientSecret; delete cfg.tastytrade.refreshToken; }
      else {
        if (body.clientSecret) cfg.tastytrade.clientSecret = String(body.clientSecret).trim();
        if (body.refreshToken) cfg.tastytrade.refreshToken = String(body.refreshToken).trim();
        if (body.sandbox !== undefined) cfg.tastytrade.apiBaseUrl = body.sandbox ? 'https://api.cert.tastyworks.com' : 'https://api.tastyworks.com';
      }
      saveConfig(cfg);
      access = { token: null, exp: 0 }; quote = { data: null, exp: 0 }; resolveCache.clear(); lastError = null;
      if (!body.clear && isConfigured()) {
        try { await getQuoteToken(true); } catch (e) { lastError = e.message; return send(res, 200, { ok: false, error: e.message }); }
      }
      return send(res, 200, { ok: true });
    }

    const file = path.normalize(path.join(PUBLIC_DIR, p === '/' ? 'index.html' : p));
    if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
    return serveFile(res, file);
  } catch (e) {
    lastError = e.message;
    return send(res, 500, { error: e.message });
  }
});

const PORT = Number(process.env.PORT) || loadConfig().port || 8787;
server.listen(PORT, '127.0.0.1', () => {
  const ver = currentVersion();
  console.log(`\n  Charts ${ver ? ver + ' ' : ''}running at  http://localhost:${PORT}\n`);
  console.log(usePublic() ? '  Data: Public.com (stocks, ETFs, indexes, crypto; futures from free Yahoo data)\n'
    : isConfigured() && preferredSource() !== 'free' ? '  Data: tastytrade (DXLink)\n'
    : FORCE_DEMO || dataSource() === 'demo' ? '  Data: DEMO (generated prices)\n'
    : '  Data: free delayed prices from Yahoo Finance (futures about 10 minutes behind).\n  For real-time data, add a tastytrade login in the app under Settings.\n');
  console.log('  Keep this window open while you chart.');
  console.log('  To stop the app: close this window, or press Ctrl+C here (answer Y if asked "Terminate batch job").\n');
});
process.on('SIGINT', () => { cacheSaveAll(true); console.log('\n  Charts stopped. You can close this window.\n'); process.exit(0); });
