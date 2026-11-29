// High stats for the investor lenses (v22): per-symbol all-time high
// (10y daily closes) + oldest date within ±2% of the session close.
// Output: high-stats.json — {ath, athDate, sameDate, samePrice} per
// symbol. The page renders the six popup lines from this file + the
// live price in market-data.json (% of high and % needed are computed
// in the browser, so they stay current between weekly refreshes).
// The same-date/ATH themselves are as-of the session close (weekly
// Saturday refresh). Usage: node scripts/fetch-high-stats.js
// Lookback is 10y of DAILY closes (range=10y returns daily bars,
// verified 29 Nov 2026: 2,472 points for TCS). A stock whose true
// ATH predates the 10y window shows its 10y high — the popup labels
// the section with the window so this is never a silent mislabel.
const fs = require('fs');
const path = require('path');
const DIR = path.join(__dirname, '..');
const md = JSON.parse(fs.readFileSync(path.join(DIR, 'market-data.json'), 'utf8'));
const SESSION = md.sessionDate; // e.g. "27 Nov 2026"
const BAND = 0.02; // ±2% "same price" band (Shiva, 29 Nov 2026)

function buildUnion() {
  const wl = JSON.parse(fs.readFileSync(path.join(DIR, 'watchlist.json'), 'utf8'));
  const fl = JSON.parse(fs.readFileSync(path.join(DIR, 'final-lists.json'), 'utf8'));
  const map = new Map();
  for (const s of wl.stocks) map.set(s.sym, { sym: s.sym, exch: s.exch });
  for (const sym of fl.indices.NIFTY500) if (!map.has(sym)) map.set(sym, { sym, exch: 'NS' });
  return [...map.values()].sort((a, b) => a.sym.localeCompare(b.sym));
}
const stockList = buildUnion();
const FETCH = stockList.map(w => ({ key: w.sym, ysym: w.sym + (w.exch === 'BO' ? '.BO' : '.NS') }));
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];

function istNow() {
  return new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true });
}
function istDate(ts) {
  return new Date(ts * 1000).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });
}
function isoDate(ts) {
  const d = new Date(ts * 1000);
  return d.toISOString().slice(0, 10);
}
async function fetchChart(ysym, range) {
  const q = encodeURIComponent(ysym);
  for (const host of HOSTS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25000);
      const r = await fetch(`https://${host}/v8/finance/chart/${q}?range=${range}&interval=1d`, { headers: { 'User-Agent': UA }, signal: ctrl.signal });
      clearTimeout(timer);
      if (!r.ok) continue;
      const j = await r.json();
      const res = j && j.chart && j.chart.result && j.chart.result[0];
      if (!res) continue;
      return res;
    } catch (e) { /* try next host */ }
  }
  return null;
}
// Daily closes, nulls dropped, sorted by time. Yahoo's close series is
// split/bonus-adjusted, which is the right basis for price-level stats.
function parseCloses(res) {
  const ts = res.timestamp || [];
  const quo = (res.indicators && res.indicators.quote && res.indicators.quote[0]) || {};
  const closes = quo.close || [];
  const out = [];
  for (let i = 0; i < ts.length; i++) {
    const c = closes[i];
    if (c === null || c === undefined) continue;
    out.push({ t: ts[i], c });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}
async function main() {
  const stocks = {};
  const missing = [];
  const CHUNK = 20;
  for (let i = 0; i < FETCH.length; i += CHUNK) {
    const chunk = FETCH.slice(i, i + CHUNK);
    const results = await Promise.all(chunk.map(async ({ key: sym, ysym }) => {
      const res = await fetchChart(ysym, '10y');
      if (!res) return { sym, ok: false, reason: 'no response' };
      let candles = parseCloses(res);
      if (!candles.length) return { sym, ok: false, reason: 'no candles' };
      // Degenerate/stale series: JBCHEPHARM returns a single candle
      // from Jul 2026 (same reason the weekly fetch treats it as
      // missing) — a 1-candle "history" would make ATH = current price
      // and is meaningless. Require a live series reaching the session.
      if (candles.length < 10) return { sym, ok: false, reason: 'too few candles' };
      const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
      const sp = SESSION.split(' ');
      const sessionDate = new Date(Date.UTC(+sp[2], MONTHS[sp[1]], +sp[0]));
      const lastParts = istDate(candles[candles.length - 1].t).split(' ');
      const lastUTC = new Date(Date.UTC(+lastParts[2], MONTHS[lastParts[1]], +lastParts[0]));
      if ((sessionDate - lastUTC) / 86400000 > 10) return { sym, ok: false, reason: 'stale series' };
      // Reference price = session close. Prefer the session candle;
      // fall back to the market-data.json close (same rule as the
      // weekly-prices fetch — Yahoo sometimes nulls the session close).
      let si = -1;
      for (let k = candles.length - 1; k >= 0; k--) {
        if (istDate(candles[k].t) === SESSION) { si = k; break; }
      }
      let ref;
      if (si >= 0) ref = candles[si].c;
      else if (md.stocks[sym] && md.stocks[sym].p !== null && md.stocks[sym].p !== undefined) ref = md.stocks[sym].p;
      else return { sym, ok: false, reason: 'no session close' };
      // ATH close: max close in the 10y window; on ties take the most
      // recent date (last time at the high).
      let ath = -Infinity, athDate = null;
      for (const cd of candles) {
        if (cd.c >= ath) { ath = cd.c; athDate = isoDate(cd.t); }
      }
      // Oldest date within ±2% of the session close.
      const lo = ref * (1 - BAND), hi = ref * (1 + BAND);
      let same = null;
      for (const cd of candles) {
        if (cd.c >= lo && cd.c <= hi) { same = cd; break; }
      }
      return { sym, ok: true, ath, athDate, sameDate: same ? isoDate(same.t) : null, samePrice: same ? same.c : null, n: candles.length };
    }));
    for (const r of results) {
      if (!r.ok) { missing.push(r.sym); continue; }
      stocks[r.sym] = { ath: +r.ath.toFixed(2), athDate: r.athDate, sameDate: r.sameDate, samePrice: r.samePrice === null ? null : +r.samePrice.toFixed(2) };
    }
    process.stdout.write(`  ${Math.min(i + CHUNK, FETCH.length)}/${FETCH.length} symbols\r`);
    await new Promise(res => setTimeout(res, 150));
  }
  console.log(`\n${Object.keys(stocks).length} stocks, ${missing.length} missing: ${missing.join(', ') || 'none'}`);
  const out = {
    version: 1,
    fetchedAtIST: istNow(),
    sessionDate: SESSION,
    lookback: '10y',
    band: BAND,
    source: 'Yahoo Finance (NSE feed) via query1/query2 — 10y daily closes',
    stocks,
    missing,
  };
  fs.writeFileSync(path.join(DIR, 'high-stats.json'), JSON.stringify(out));
  console.log('wrote high-stats.json');
  if (stocks.TCS) console.log('check TCS:', JSON.stringify(stocks.TCS));
}
main().catch(e => { console.error(e); process.exit(1); });
