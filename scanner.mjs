// Zone Reversal Scanner: headless version for GitHub Actions + Telegram alerts.
// Same engine as zone-reversal-scanner.html. Needs Node 22+ (built-in WebSocket). No dependencies.
import fs from 'node:fs';

/* ---------- Settings (same defaults as the web page) ---------- */
const TF = 3600;          // level timeframe in seconds: 1800 (M30), 3600 (H1) or 14400 (H4)
const MIN_RR = 2.5;       // min reward:risk
const MIN_CONF = 60;      // min confidence %
const COOLDOWN_H = 6;     // don't repeat the same alert within this many hours
const STATE_FILE = 'state.json';
const HT = { 1800: 900, 3600: 900, 14400: 3600 };
const PUB = 'wss://api.derivws.com/trading/v1/options/ws/public';
const LEGACY = 'wss://ws.derivws.com/websockets/v3?app_id=1089';
const TG_TOKEN = process.env.TELEGRAM_TOKEN, TG_CHAT = process.env.TELEGRAM_CHAT_ID;

/* ---------- Markets ---------- */
const SYMS = {};
[10, 25, 50, 75, 100].forEach(n => SYMS['R_' + n] = 'Volatility ' + n);
[10, 15, 25, 30, 50, 75, 90, 100, 150, 250].forEach(n => SYMS['1HZ' + n + 'V'] = 'Volatility ' + n + ' (1s)');
[10, 25, 50, 75, 100].forEach(n => SYMS['JD' + n] = 'Jump ' + n);
Object.assign(SYMS, { stpRNG: 'Step 100', stpRNG2: 'Step 200', stpRNG3: 'Step 300', stpRNG4: 'Step 400', stpRNG5: 'Step 500', RDBULL: 'Bull Market', RDBEAR: 'Bear Market', DSI10: 'Drift Switch 10', DSI20: 'Drift Switch 20', DSI30: 'Drift Switch 30' });
[300, 500, 900, 1000].forEach(n => { const k = n === 500 || n === 900 || n === 1000 ? '' : 'N'; SYMS['BOOM' + n + k] = 'Boom ' + n; SYMS['CRASH' + n + k] = 'Crash ' + n });

/* ---------- Zone engine (copied from the web page) ---------- */
const fmt = v => v.toFixed(v >= 1000 ? 2 : v >= 100 ? 3 : 4);
const atr = (h, l, c, p = 14) => { let s = 0; for (let i = c.length - p; i < c.length; i++) s += Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])); return s / p };
const flip = a => a.map(x => -x), flipS = S => ({ o: flip(S.o), h: flip(S.l), l: flip(S.h), c: flip(S.c) });
const pivL = (l, i, k = 3) => { for (let j = 1; j <= k; j++) if (!(l[i] < l[i - j] && l[i] <= l[i + j])) return false; return true };
const pivH = (h, i, k = 3) => { for (let j = 1; j <= k; j++) if (!(h[i] > h[i - j] && h[i] >= h[i + j])) return false; return true };
function confirmTrig(L) {
  if (!L || L.c.length < 8) return false; const m = L.c.length - 2, { o, h, l, c } = L, body = Math.abs(c[m] - o[m]), rg = h[m] - l[m] || 1e-9, lw = Math.min(o[m], c[m]) - l[m];
  const eng = c[m] > o[m] && c[m - 1] < o[m - 1] && c[m] >= o[m - 1], pin = lw > 2 * body && lw > .5 * rg && c[m] > l[m] + .6 * rg, brk = c[m] > Math.max(h[m - 1], h[m - 2], h[m - 3]);
  return eng || pin || brk;
}
function setup(S, L, up, mr) {
  const { o, h, l, c } = S, n = c.length; if (n < 60) return null; const t = n - 1, A = atr(h, l, c), p = c[t], cands = [];
  const W = up ? { sp: 'support', lo: 'low', dn: 'drop', rt: 'rally' } : { sp: 'resistance', lo: 'high', dn: 'rally', rt: 'drop' };
  for (let i = 4; i < n - 6; i++) {
    if (pivL(l, i)) {
      let ok = true; for (let j = i + 1; j <= t; j++) if (l[j] < l[i]) { ok = false; break }
      if (ok) { const top = Math.max(l[i] + .15 * A, Math.min(Math.min(o[i], c[i]), l[i] + .8 * A)); cands.push({ k: 'SR', top, bot: l[i], entry: top, sl: l[i] - .3 * A, age: t - i, lvl: l[i], i }) }
    }
    if (pivH(h, i)) {
      let j = i + 1; while (j <= t && c[j] <= h[i]) j++;
      if (j < t - 1) {
        let hold = true; for (let q = j; q <= t; q++) if (c[q] < h[i] - .5 * A) { hold = false; break }
        if (hold) cands.push({ k: 'BR', top: h[i], bot: h[i] - .5 * A, entry: h[i], sl: h[i] - .9 * A, age: t - i, lvl: h[i], i })
      }
    }
  }
  const pool = cands.filter(z => p >= z.bot && p - z.entry <= 6 * A && z.entry - z.sl >= .25 * A && z.entry - z.sl <= 3 * A).sort((a, b) => Math.abs(p - a.entry) - Math.abs(p - b.entry));
  const z = pool[0]; if (!z) return null;
  const lo3 = Math.min(l[t], l[t - 1], l[t - 2]), touched = lo3 <= z.entry + .1 * A && lo3 > z.sl;
  if (touched && p - z.entry > 1.2 * A) return null;
  let pk = t; for (let i = Math.max(0, t - 60); i <= t; i++) if (h[i] > h[pk]) pk = i;
  const peak = h[pk], imp = peak - Math.min(...l.slice(-6));
  if (t - pk > 45 || imp < 2.5 * A || peak < z.entry + 2 * A) return null;
  const tp = z.entry + .5 * (peak - z.entry), risk = z.entry - z.sl, rr = (tp - z.entry) / risk;
  if (rr < mr) return null;
  const conf = touched && confirmTrig(L), st = conf ? 'CONFIRMED' : (touched || p <= z.entry + .35 * A) ? 'AT LEVEL' : 'PENDING';
  let sc = 40, why = [];
  why.push(z.k === 'SR' ? 'Untouched swing ' + W.lo + ' at ' + fmt(z.lvl) + ' (resting liquidity)' : 'Broken level at ' + fmt(z.lvl) + ' now retested as ' + W.sp + ' (break and retest)');
  if (imp >= 4 * A) { sc += 15; why.push('Very sharp ' + W.dn + ' into the level (' + (imp / A).toFixed(1) + ' ATR)') } else { sc += 8; why.push('Sharp ' + W.dn + ' into the level (' + (imp / A).toFixed(1) + ' ATR)') }
  if (z.age >= 30) { sc += 10; why.push('Level is ' + z.age + ' candles old') }
  let eq = 0; for (let i = 4; i < n - 6; i++) if (i !== z.i && (up ? pivL(l, i) : pivH(h, i)) && Math.abs((up ? l[i] : h[i]) - z.lvl) < .5 * A) eq++;
  if (eq) { sc += 8; why.push('Level was respected ' + (eq + 1) + ' times') }
  if (z.k === 'BR') sc += 6;
  if (rr >= 6) sc += 10; else if (rr >= 4) sc += 5;
  why.push('Stop just beyond the level, target 50% back to where the ' + W.dn + ' began (R:R ' + rr.toFixed(1) + ')');
  if (st === 'CONFIRMED') { sc += 15; why.push('15m confirmation after the touch') } else if (st === 'AT LEVEL') { sc += 5; why.push('Price is at the level: wait for the 15m trigger') }
  else why.push('Place a limit order; price is ' + ((p - z.entry) / A).toFixed(1) + ' ATR away');
  return { sc: Math.min(100, sc), why, entry: z.entry, sl: z.sl, tp, lk: z.k === 'SR' ? 'Swing level' : 'Break & retest', st, dist: (p - z.entry) / A };
}
export function analyse(d, hd, mr = MIN_RR) {
  const g = k => d.map(x => +x[k]), q = k => hd.map(x => +x[k]);
  const S = { o: g('open'), h: g('high'), l: g('low'), c: g('close') }, L = { o: q('open'), h: q('high'), l: q('low'), c: q('close') };
  const a = setup(S, L, true, mr), b = setup(flipS(S), flipS(L), false, mr);
  if (a && (!b || a.sc >= b.sc)) return { ...a, dir: 'BUY' };
  if (b) return { ...b, dir: 'SELL', entry: -b.entry, sl: -b.sl, tp: -b.tp };
  return null;
}

/* ---------- Deriv connection ---------- */
function openWS(url) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(url); const t = setTimeout(() => { try { ws.close() } catch { } rej(new Error('timeout')) }, 15000);
    ws.onopen = () => { clearTimeout(t); res(ws) };
    ws.onerror = () => { clearTimeout(t); rej(new Error('connect failed')) };
  });
}
async function connect() {
  try { const w = await openWS(PUB); console.log('Connected: public feed'); return w }
  catch (e) { console.log('Public feed failed (' + e.message + '), trying legacy'); const w = await openWS(LEGACY); console.log('Connected: legacy feed'); return w }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchAll(ws) {
  let rid = 0; const pending = {}, out = {}, failed = {};
  ws.onmessage = e => {
    const r = JSON.parse(e.data), p = pending[r.req_id]; if (!p) return;
    delete pending[r.req_id]; clearTimeout(p.t);
    if (r.error) { failed[p.sym] = r.error.message; p.done() } else { (out[p.sym] ||= {})[p.g] = r.candles; p.done() }
  };
  const ask = (sym, g, count) => new Promise(done => {
    const id = ++rid; const t = setTimeout(() => { delete pending[id]; failed[sym] = 'timeout'; done() }, 15000);
    pending[id] = { sym, g, t, done };
    ws.send(JSON.stringify({ ticks_history: sym, end: 'latest', count, granularity: g, style: 'candles', req_id: id }));
  });
  const jobs = [];
  for (const s of Object.keys(SYMS)) {
    jobs.push(ask(s, TF, 400)); await sleep(250);
    jobs.push(ask(s, HT[TF], 120)); await sleep(250);
  }
  await Promise.all(jobs);
  return { out, failed };
}

/* ---------- Telegram ---------- */
async function telegram(text) {
  if (!TG_TOKEN || !TG_CHAT) { console.log('[no Telegram secrets set]\n' + text); return false }
  for (let a = 1; a <= 4; a++) {
    try {
      const r = await fetch('https://api.telegram.org/bot' + TG_TOKEN + '/sendMessage', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ chat_id: TG_CHAT, text, disable_web_page_preview: true })
      });
      if (r.ok) return true;
      console.log('Telegram error', r.status, await r.text());
      if (r.status >= 400 && r.status < 500 && r.status !== 429) return false; // wrong token/chat id: retrying won't help
    } catch (e) { console.log('Telegram attempt ' + a + ' failed: ' + (e.cause && e.cause.code || e.message)) }
    await sleep(3000 * a);
  }
  return false;
}
function message(sym, r) {
  const icon = r.dir === 'BUY' ? '🟢' : '🔴';
  return `${icon} ${r.dir} ${SYMS[sym]} (${r.st})\n` +
    `Setup: ${r.lk} | Confidence ${r.sc}%\n` +
    `Entry: ${fmt(r.entry)}\nStop: ${fmt(r.sl)}\nTarget: ${fmt(r.tp)}\n` +
    `R:R ${((Math.abs(r.tp - r.entry)) / Math.abs(r.entry - r.sl)).toFixed(1)}\n\n` +
    r.why.map(x => '• ' + x).join('\n');
}

/* ---------- Main ---------- */
const RANK = { 'AT LEVEL': 1, 'CONFIRMED': 2 };
async function main() {
  let state = {}; try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch { }
  if (process.env.TEST === 'true') await telegram('✅ Zone scanner is connected and running on GitHub.');
  const ws = await connect();
  const { out, failed } = await fetchAll(ws); ws.close();
  const bad = Object.keys(failed).length; console.log(`Fetched ${Object.keys(out).length} markets, ${bad} failed`);
  if (bad) console.log('Failed:', JSON.stringify(failed));
  const now = Date.now(); let sent = 0;
  for (const sym of Object.keys(SYMS)) {
    const d = out[sym] && out[sym][TF], hd = out[sym] && out[sym][HT[TF]];
    if (!d || !hd) continue;
    let r = null; try { r = analyse(d, hd) } catch (e) { console.log(sym, 'analyse error', e.message); continue }
    const prev = state[sym];
    if (!r || r.st === 'PENDING' || r.sc < MIN_CONF) {
      if (prev && now - prev.t > COOLDOWN_H * 3600e3) delete state[sym];
      continue;
    }
    const entryKey = fmt(r.entry), rank = RANK[r.st];
    const same = prev && prev.dir === r.dir && prev.entry === entryKey && now - prev.t < COOLDOWN_H * 3600e3;
    if (same && rank <= prev.rank) continue;
    if (!(await telegram(message(sym, r)))) { console.log('Not sent, will retry next run:', sym); continue }
    sent++;
    state[sym] = { dir: r.dir, entry: entryKey, rank, t: now };
  }
  console.log('Alerts sent:', sent);
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));
}
if (process.argv[1] && process.argv[1].endsWith('scanner.mjs')) main().catch(e => { console.error(e); process.exit(1) });
