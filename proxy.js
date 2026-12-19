// proxy.js — slkiosk proxy + kiosk API
// Env: TL_API_KEY, ADMIN_PW, DATA_DIR

const http   = require('http');
const crypto = require('crypto');
const fs     = require('fs');
const path   = require('path');

const PORT     = parseInt(process.env.PORT || '3000');
const TL_KEY   = process.env.TL_API_KEY || '';
const ADMIN_PW = process.env.ADMIN_PW   || '';
const DATA_DIR = process.env.DATA_DIR   || '/data/kiosks';

if (!TL_KEY) console.warn('⚠️  TL_API_KEY saknas');
if (!ADMIN_PW) {
  console.error('❌ ADMIN_PW saknas — sätt det i .env. Startar inte utan adminlösenord.');
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });

// ── Helpers ────────────────────────────────────────────────
function json(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', ...extraHeaders });
  res.end(body);
}

// Klientens IP. Cloudflare skriver över CF-Connecting-IP (kan inte spoofas via
// tunneln); faller tillbaka på X-Real-IP / socketen vid direktåtkomst på LAN.
function clientIp(req) {
  return String(req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || req.socket.remoteAddress || 'okand')
    .split(',')[0].trim();
}

// Enkel fönsterbaserad begränsare: max `limit` händelser per `windowMs` och nyckel.
function makeLimiter(limit, windowMs) {
  const hits = new Map(); // key -> [timestamps]
  const prune = (arr, now) => { while (arr.length && now - arr[0] > windowMs) arr.shift(); return arr; };
  setInterval(() => {
    const now = Date.now();
    for (const [k, arr] of hits) if (!prune(arr, now).length) hits.delete(k);
  }, windowMs).unref();
  return {
    // Räknar upp och returnerar true om gränsen INTE är passerad.
    take(key) {
      const now = Date.now();
      const arr = prune(hits.get(key) || [], now);
      hits.set(key, arr);
      if (arr.length >= limit) return false;
      arr.push(now);
      return true;
    },
    // Utan att räkna upp — används för att se om någon redan är spärrad.
    blocked(key) {
      const now = Date.now();
      const arr = prune(hits.get(key) || [], now);
      return arr.length >= limit;
    },
  };
}

const proxyLimiter    = makeLimiter(120, 60_000);   // per IP: anrop mot /proxy per minut
const upstreamLimiter = makeLimiter(240, 60_000);   // globalt: riktiga anrop mot Trafiklab/SL per minut
const authFailLimiter = makeLimiter(10, 15 * 60_000); // per IP: felaktiga lösenord per 15 min

// Jämför lösenord i konstant tid (hashar först så längden inte läcker).
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
function pwMatches(candidate) {
  return crypto.timingSafeEqual(sha(candidate), sha(ADMIN_PW));
}

function readJSON(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch(e) { return fallback; }
}

function writeJSON(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function slugOk(slug) {
  return /^[a-z0-9_-]{1,60}$/.test(slug);
}

// ── Behörighet ─────────────────────────────────────────────
// Två roller: "master" (ADMIN_PW, ser och gör allt) och "kiosk" (kundnyckel som
// bara gäller en kiosk). Nyckeln har formen "<slug>.<slumptext>"; bara dess
// SHA-256 sparas, i <slug>/auth.json (aldrig i config.json som läses publikt).
const keyFile = slug => path.join(DATA_DIR, slug, 'auth.json');
const keyHash = k => crypto.createHash('sha256').update(String(k)).digest('hex');

function roleOf(given) {
  if (typeof given !== 'string' || !given || given.length > 200) return null;
  if (pwMatches(given)) return { role: 'master' };
  const dot = given.indexOf('.');
  if (dot < 1) return null;
  const slug = given.slice(0, dot);
  if (!slugOk(slug)) return null;
  const auth = readJSON(keyFile(slug));
  if (!auth || typeof auth.hash !== 'string' || auth.hash.length !== 64) return null;
  const a = Buffer.from(auth.hash, 'hex'), b = Buffer.from(keyHash(given), 'hex');
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return { role: 'kiosk', slug };
  return null;
}

// Kontrollerar behörighet. Skriver själv svaret (401/403/429) och returnerar
// false om anropet ska avbrytas, annars rollen. Felaktiga nycklar räknas per IP.
//   opts.slug       — kioskens slug (en kundnyckel gäller bara sin egen)
//   opts.masterOnly — kräver huvudlösenordet
//   opts.anyRole    — vilken giltig roll som helst (whoami, egen lista)
function requireAuth(req, res, opts = {}) {
  const ip = clientIp(req);
  if (authFailLimiter.blocked(ip)) {
    json(res, 429, { error: 'För många felaktiga försök — vänta en stund' }, { 'Retry-After': '900' });
    return false;
  }
  const r = roleOf(req.headers['x-admin-password']);
  if (!r) {
    authFailLimiter.take(ip);
    json(res, 401, { error: 'Ej autentiserad' });
    return false;
  }
  if (r.role === 'master') return r;
  if (opts.masterOnly || (!opts.anyRole && opts.slug !== r.slug)) {
    json(res, 403, { error: 'Saknar behörighet för den här åtgärden' });
    return false;
  }
  return r;
}

function readBody(req, maxBytes = 2_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', chunk => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        done = true;
        reject(new Error('Too large'));
        req.destroy(); // sluta ta emot data
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', e => { if (!done) { done = true; reject(e); } });
  });
}

function listKiosks() {
  try {
    return fs.readdirSync(DATA_DIR)
      .filter(d => slugOk(d) && fs.statSync(path.join(DATA_DIR, d)).isDirectory())
      .map(slug => {
        const cfg = readJSON(path.join(DATA_DIR, slug, 'config.json'), {});
        return { slug, brandname: cfg.brandname || slug, accent: cfg.accent || '#1a2535', hasKey: fs.existsSync(keyFile(slug)) };
      });
  } catch(e) { return []; }
}

const MAX_STOPS = 4;
function checkStops(body) {
  if (body && Array.isArray(body.stops) && body.stops.length > MAX_STOPS)
    throw new Error(`Max ${MAX_STOPS} hållplatser per kiosk`);
  // stopModes[i] = vilka trafikslag som visas för hållplats i (tom lista = alla)
  if (body && body.stopModes !== undefined) {
    const ok = ['METRO', 'BUS', 'TRAM', 'TRAIN', 'SHIP', 'FERRY'];
    if (!Array.isArray(body.stopModes) || body.stopModes.length > MAX_STOPS ||
        !body.stopModes.every(a => Array.isArray(a) && a.length <= ok.length && a.every(m => ok.includes(m))))
      throw new Error('Ogiltigt värde för stopModes');
  }
  // stopLines[i] = vilka linjer (och färdriktningar) som visas för hållplats i (tom lista = alla)
  // Varje val: { line, dc (SL:s riktningskod, valfri), dirs (slutstationer, valfri), mode, label }
  if (body && body.stopLines !== undefined) {
    const str = (v, n) => v === undefined || (typeof v === 'string' && v.length <= n);
    const okSel = f => f && typeof f === 'object' && typeof f.line === 'string' && /^[\p{L}\p{N} -]{1,12}$/u.test(f.line) &&
      (f.dc === undefined || f.dc === '' || /^\d{1,2}$/.test(String(f.dc))) && str(f.mode, 10) && str(f.label, 80) &&
      (f.dirs === undefined || (Array.isArray(f.dirs) && f.dirs.length <= 20 && f.dirs.every(d => typeof d === 'string' && d.length <= 80)));
    if (!Array.isArray(body.stopLines) || body.stopLines.length > MAX_STOPS ||
        !body.stopLines.every(a => Array.isArray(a) && a.length <= 60 && a.every(okSel)))
      throw new Error('Ogiltigt värde för stopLines');
  }
}

// Öppettider: rubrik + högst 3 rader {d: dag, t: tid}
function checkHours(body) {
  if (!body) return;
  if (body.hoursTitle !== undefined && (typeof body.hoursTitle !== 'string' || body.hoursTitle.length > 40))
    throw new Error('Ogiltig rubrik för öppettider (max 40 tecken)');
  if (body.hours !== undefined) {
    if (!Array.isArray(body.hours) || body.hours.length > 3)
      throw new Error('Max 3 rader med öppettider');
    for (const r of body.hours)
      if (!r || typeof r.d !== 'string' || typeof r.t !== 'string' || r.d.length > 40 || r.t.length > 40)
        throw new Error('Ogiltig rad i öppettider (max 40 tecken per fält)');
  }
  for (const k of ['showWeather', 'showHours', 'showQr', 'showTicker'])
    if (body[k] !== undefined && typeof body[k] !== 'boolean') throw new Error(`${k} måste vara true/false`);
}

// ── Default config template ────────────────────────────────
function defaultConfig(slug) {
  return {
    slug,
    brandname:   slug.replace(/_/g,' ').replace(/\b\w/g, c => c.toUpperCase()),
    accent:      '#1a2535',
    accenttext:  '#ffffff',
    brand:       '',
    brandcolor:  false,
    hideBrandText: false,
    qr:          '',
    qrlabel:     'Öppna i\nmobilen',
    showWeather: true,
    showHours:   false,
    showQr:      true,
    showTicker:  true,
    hoursTitle:  'Öppettider',
    hours:       [],
    stops:       [],
    stopNames:   [],
    colors:      [],
    icons:       [],
    lat:         59.3293,
    lon:         18.0686,
    proxy:       '/api/proxy',
  };
}

function defaultInfo() {
  return [
    { tag: 'Info', text: 'Välkommen! Skanna QR-koden för mer information.' },
    { tag: 'SL',   text: 'Avgångsinformation via Trafiklab · trafiklab.se · CC BY 4.0' },
  ];
}

// ── Logo normaliser (server-side, base64 in/out) ───────────
function normaliseSVG(svgText) {
  // Remove width/height attributes from root SVG, keep viewBox
  let s = svgText.trim();

  // Ensure viewBox exists — if not, try to derive from width/height
  if (!s.includes('viewBox')) {
    const wm = s.match(/\bwidth=["']([0-9.]+)/);
    const hm = s.match(/\bheight=["']([0-9.]+)/);
    if (wm && hm) {
      s = s.replace(/<svg/, `<svg viewBox="0 0 ${wm[1]} ${hm[1]}"`);
    }
  }

  // Remove fixed width/height from root SVG element (allow CSS to control size)
  s = s.replace(/(<svg[^>]*?)\s+width=["'][^"']*["']/g, '$1');
  s = s.replace(/(<svg[^>]*?)\s+height=["'][^"']*["']/g, '$1');

  // Replace hard-coded black/dark fills with currentColor so CSS invert works
  s = s.replace(/fill=["']#(000000|000|1[a-f0-9]{5}|2[a-f0-9]{5})["']/gi, 'fill="currentColor"');
  s = s.replace(/fill=["']black["']/gi, 'fill="currentColor"');

  return s;
}

// ── Trafiklab/SL-proxy ─────────────────────────────────────
// Bara dessa uppströms-anrop släpps igenom (exakt värd + sökväg, övriga
// parametrar slängs). Nyckeln till Trafiklab läggs på här, så utan strikta
// regler och cache skulle vem som helst kunna förbruka kvoten.
// ttl   = hur länge ett lyckat svar återanvänds
// stale = hur länge ett gammalt lyckat svar får visas om uppströms felar
const PROXY_ROUTES = [
  { host: 'realtime-api.trafiklab.se',   re: /^\/v1\/departures\/\d{9}$/,          ttl: 20_000,        stale: 10 * 60_000,        tlKey: true },
  { host: 'transport.integration.sl.se', re: /^\/v1\/sites\/\d{1,9}\/departures$/, ttl: 20_000,        stale: 10 * 60_000 },
  { host: 'transport.integration.sl.se', re: /^\/v1\/sites$/,                      ttl: 24 * 3600_000, stale: 7 * 24 * 3600_000, query: 'expand=false' },
];
const proxyCache    = new Map(); // cacheKey -> { good, bad }
const proxyInflight = new Map(); // cacheKey -> Promise (samma anrop delas)
const PROXY_CACHE_MAX = 500;

async function fetchUpstream(route, upstreamUrl) {
  if (!upstreamLimiter.take('global')) {
    console.warn('[proxy] global uppströmsgräns nådd — nekar anrop');
    return { status: 429, type: 'application/json', body: Buffer.from(JSON.stringify({ error: 'Intern gräns nådd, försök igen om en stund' })), ts: Date.now() };
  }
  const r = await fetch(upstreamUrl, {
    headers: { 'Accept': 'application/json', 'User-Agent': 'slkiosk-proxy/2.1' },
    signal: AbortSignal.timeout(8000),
    redirect: 'error',
  });
  const body = Buffer.from(await r.arrayBuffer());
  return { status: r.status, type: r.headers.get('content-type') || 'application/json', body, ts: Date.now() };
}

function sendProxied(res, entry, cacheState) {
  res.writeHead(entry.status, {
    'Content-Type': entry.type,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-cache',
    'X-Cache': cacheState,
  });
  res.end(entry.body);
}

async function handleProxy(req, res, parsed) {
  if (req.method !== 'GET') return json(res, 405, { error: 'Endast GET' });
  if (!proxyLimiter.take(clientIp(req)))
    return json(res, 429, { error: 'För många anrop' }, { 'Retry-After': '60' });

  let target;
  try { target = new URL(parsed.searchParams.get('url') || ''); }
  catch(e) { return json(res, 400, { error: 'Ogiltig URL' }); }

  const route = target.protocol === 'https:' && PROXY_ROUTES.find(r => r.host === target.hostname && r.re.test(target.pathname));
  if (!route) return json(res, 403, { error: 'Anropet är inte tillåtet' });
  if (route.tlKey && !TL_KEY) return json(res, 503, { error: 'TL_API_KEY saknas på servern' });

  const upstreamUrl = new URL(`https://${route.host}${target.pathname}`);
  if (route.query) upstreamUrl.search = route.query;
  const cacheKey = upstreamUrl.host + upstreamUrl.pathname + upstreamUrl.search; // utan nyckeln
  if (route.tlKey) upstreamUrl.searchParams.set('key', TL_KEY);

  const now = Date.now();
  const entry = proxyCache.get(cacheKey) || {};
  const staleOk = e => e.good && now - e.good.ts < route.stale;

  if (entry.good && now - entry.good.ts < route.ttl) return sendProxied(res, entry.good, 'HIT');
  // Nyligen fel? Hamra inte uppströms — visa gammalt svar om det finns.
  if (entry.bad && now - entry.bad.ts < 5000)
    return staleOk(entry) ? sendProxied(res, entry.good, 'STALE') : sendProxied(res, entry.bad, 'ERR');

  let p = proxyInflight.get(cacheKey);
  if (!p) {
    p = fetchUpstream(route, upstreamUrl).finally(() => proxyInflight.delete(cacheKey));
    proxyInflight.set(cacheKey, p);
  }
  let result;
  try { result = await p; }
  catch(e) {
    result = { status: 502, type: 'application/json', body: Buffer.from(JSON.stringify({ error: 'Uppströms ej nåbar: ' + e.message })), ts: Date.now() };
  }

  // SL svarar ibland med en tom avgångslista fast trafiken går. Ersätt inte ett färskt svar
  // med avgångar med ett tomt: visa det förra (högst 10 min gammalt) och fråga igen nästa gång.
  if (result.status === 200 && entry.good && now - entry.good.ts < 10 * 60_000 &&
      /\/departures(\/|$)/.test(target.pathname) && depCount(result.body) === 0 && depCount(entry.good.body) > 0) {
    console.warn(`[proxy] ${route.host}${target.pathname}: tomt svar, visar förra`);
    return sendProxied(res, entry.good, 'STALE');
  }
  if (result.status === 200) {
    rememberFromProxy(target.pathname, route, result.body);
    proxyCache.set(cacheKey, { good: result, bad: null });
    if (proxyCache.size > PROXY_CACHE_MAX) proxyCache.delete(proxyCache.keys().next().value);
    return sendProxied(res, result, 'MISS');
  }
  console.warn(`[proxy] ${route.host}${target.pathname} ← ${result.status}`);
  proxyCache.set(cacheKey, { good: entry.good || null, bad: result });
  return staleOk(entry) ? sendProxied(res, entry.good, 'STALE') : sendProxied(res, result, 'ERR');
}

function depCount(body) {
  try { const d = JSON.parse(body).departures; return Array.isArray(d) ? d.length : -1; } catch { return -1; }
}

// ── Linjer per hållplats (för linjevalet i admin) ──────────
// Tre källor, så att alla linjer går att välja även när de inte går just nu:
//  1. SL:s avgångar 20 timmar framåt (forecast=1200), cache 6 h
//  2. minnet: linjer som setts vid hållplatsen i kioskernas egna anrop (sparas 90 dygn)
//  3. manuellt tillagda linjer (i admin)
const LINES_DIR = path.join(path.dirname(DATA_DIR), 'stoplines');
const LINES_KEEP_MS = 90 * 24 * 3600_000;
const LINES_TTL = 6 * 3600_000;
const stopLinesCache = new Map();          // id -> { ts, deps }
let knownStops = { ts: 0, set: new Set() };

// Bara hållplatser som finns i någon kiosk minns (annars kan vem som helst fylla disken).
function configuredStops() {
  if (Date.now() - knownStops.ts < 5 * 60_000) return knownStops.set;
  const set = new Set();
  for (const k of listKiosks()) (readJSON(path.join(DATA_DIR, k.slug, 'config.json'), {}).stops || []).forEach(x => set.add(String(x)));
  knownStops = { ts: Date.now(), set };
  return set;
}
const normMode = m => { const u = String(m || 'BUS').toUpperCase(); return ['FERRY', 'SHIP', 'BOAT', 'WATER'].includes(u) ? 'SHIP' : u; };
const clip = (v, n) => String(v == null ? '' : v).slice(0, n);

function depsFromSL(data) {
  return (data.departures || []).map(x => ({ line: clip(x.line?.designation || x.line?.name, 12), mode: normMode(x.line?.transport_mode),
    dc: x.direction_code != null ? clip(x.direction_code, 2) : '', dest: clip(x.destination || x.direction, 80), plat: clip(x.stop_point?.designation, 10) }))
    .filter(d => d.line);
}
function depsFromTL(data) {
  return (data.departures || []).map(x => ({ line: clip(x.route?.designation || x.route?.name, 12), mode: normMode(x.route?.transport_mode),
    dc: '', dest: clip(x.route?.direction || x.destination, 80), plat: clip(x.stop_point?.designation, 10) }))
    .filter(d => d.line);
}

function rememberLines(id, deps) {
  if (!deps.length || !configuredStops().has(String(id))) return;
  const file = path.join(LINES_DIR, `${id}.json`);
  const hist = readJSON(file, {});
  const now = Date.now();
  let changed = false;
  for (const d of deps) {
    const k = `${d.line}|${d.dc}|${d.dest}`;
    const e = hist[k];
    if (!e) { hist[k] = { line: d.line, dc: d.dc, mode: d.mode, dest: d.dest, plats: d.plat ? [d.plat] : [], seen: now }; changed = true; continue; }
    if (d.plat && !e.plats.includes(d.plat) && e.plats.length < 6) { e.plats.push(d.plat); changed = true; }
    if (now - e.seen > 3600_000) { e.seen = now; changed = true; }   // skriv högst en gång i timmen per linje
  }
  for (const [k, e] of Object.entries(hist)) if (now - e.seen > LINES_KEEP_MS) { delete hist[k]; changed = true; }
  const keys = Object.keys(hist);
  if (keys.length > 400) { keys.sort((a, b) => hist[a].seen - hist[b].seen).slice(0, keys.length - 400).forEach(k => delete hist[k]); }
  if (!changed) return;
  try { fs.mkdirSync(LINES_DIR, { recursive: true }); writeJSON(file, hist); } catch (e) { console.warn('[stoplines]', e.message); }
}

function rememberFromProxy(pathname, route, body) {
  try {
    let m = pathname.match(/^\/v1\/sites\/(\d{1,9})\/departures$/);
    if (m && route.host === 'transport.integration.sl.se') return rememberLines(m[1], depsFromSL(JSON.parse(body)));
    m = pathname.match(/^\/v1\/departures\/(\d{9})$/);
    if (m && route.host === 'realtime-api.trafiklab.se') return rememberLines(m[1], depsFromTL(JSON.parse(body)));
  } catch (e) { /* trasigt svar: inget att minnas */ }
}

async function handleStopLines(req, res, id) {
  if (req.method !== 'GET') return json(res, 405, { error: 'Endast GET' });
  if (!/^\d{1,9}$/.test(id)) return json(res, 400, { error: 'Ogiltigt hållplats-id' });
  if (!proxyLimiter.take(clientIp(req))) return json(res, 429, { error: 'För många anrop' }, { 'Retry-After': '60' });
  let c = stopLinesCache.get(id);
  if (!c || Date.now() - c.ts > LINES_TTL) {
    let deps = [];
    try {
      if (/^\d{9}$/.test(id) && TL_KEY) {
        const u = new URL(`https://realtime-api.trafiklab.se/v1/departures/${id}`); u.searchParams.set('key', TL_KEY);
        const r = await fetchUpstream({}, u);
        if (r.status === 200) deps = depsFromTL(JSON.parse(r.body));
      } else {
        const r = await fetchUpstream({}, new URL(`${SL_BASE}/sites/${id}/departures?forecast=1200`));
        if (r.status === 200) deps = depsFromSL(JSON.parse(r.body));
      }
    } catch (e) { console.warn('[stoplines]', id, e.message); }
    c = { ts: Date.now(), deps };
    stopLinesCache.set(id, c);
    if (stopLinesCache.size > 300) stopLinesCache.delete(stopLinesCache.keys().next().value);
    rememberLines(id, deps);
  }
  // Slå ihop prognos och minne per linje + färdriktning (utan riktningskod: per slutstation).
  const groups = new Map();
  const add = (d, src, seen) => {
    const k = d.dc ? `${d.line}|dc${d.dc}` : `${d.line}|${d.dest}`;
    if (!groups.has(k)) groups.set(k, { line: d.line, dc: d.dc || '', mode: d.mode, dirs: new Map(), plats: new Set(), upcoming: false, lastSeen: 0 });
    const g = groups.get(k);
    if (d.dest) g.dirs.set(d.dest, (g.dirs.get(d.dest) || 0) + (src === 'now' ? 2 : 1));
    (d.plats || (d.plat ? [d.plat] : [])).forEach(p => g.plats.add(p));
    if (src === 'now') g.upcoming = true;
    g.lastSeen = Math.max(g.lastSeen, seen || 0);
  };
  c.deps.forEach(d => add(d, 'now', c.ts));
  const now = Date.now();
  Object.values(readJSON(path.join(LINES_DIR, `${id}.json`), {})).forEach(e => { if (now - e.seen <= LINES_KEEP_MS) add(e, 'hist', e.seen); });
  const lines = [...groups.values()].map(g => ({ line: g.line, dc: g.dc, mode: g.mode, upcoming: g.upcoming, lastSeen: g.lastSeen,
    dirs: [...g.dirs.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]).slice(0, 20), plats: [...g.plats].sort() }));
  return json(res, 200, { id, ts: c.ts, lines });
}

// ── Hållplatsindex med trafikslag ──────────────────────────
// SL:s /sites saknar trafikslag; det finns bara på stop-points (stop_area.type).
// Vi slår ihop dem här en gång per dygn och skickar en slimmad lista (m = slag).
const SL_BASE = 'https://transport.integration.sl.se/v1';
const MODE_OF_TYPE = { METROSTN: 'METRO', BUSTERM: 'BUS', TRAMSTN: 'TRAM', RAILWSTN: 'TRAIN', SHIPBER: 'SHIP', FERRYBER: 'SHIP' };
const MODE_ORDER = ['METRO', 'TRAIN', 'TRAM', 'BUS', 'SHIP'];
const STOP_INDEX_TTL = 24 * 3600_000, STOP_INDEX_STALE = 7 * 24 * 3600_000;
let stopIndex = null;      // { ts, body }
let stopIndexBad = 0;      // tid för senaste misslyckande
let stopIndexInflight = null;

async function slJson(pathname) {
  const r = await fetch(SL_BASE + pathname, {
    headers: { 'Accept': 'application/json', 'User-Agent': 'slkiosk-proxy/2.1' },
    signal: AbortSignal.timeout(40_000),
    redirect: 'error',
  });
  if (!r.ok) throw new Error(`SL ${pathname} → ${r.status}`);
  return r.json();
}

async function buildStopIndex() {
  const [sites, points] = await Promise.all([slJson('/sites?expand=true'), slJson('/stop-points')]);
  const areaMode = new Map();
  for (const sp of points) {
    const m = MODE_OF_TYPE[sp.stop_area && sp.stop_area.type];
    if (m && !areaMode.has(sp.stop_area.id)) areaMode.set(sp.stop_area.id, m);
  }
  const out = sites.map(s => {
    const modes = new Set((s.stop_areas || []).map(a => areaMode.get(a)).filter(Boolean));
    return {
      id: s.id, name: s.name, note: s.note || '', lat: s.lat, lon: s.lon,
      m: MODE_ORDER.filter(x => modes.has(x)),
    };
  });
  return Buffer.from(JSON.stringify(out));
}

async function handleStopIndex(req, res) {
  if (req.method !== 'GET') return json(res, 405, { error: 'Endast GET' });
  if (!proxyLimiter.take(clientIp(req)))
    return json(res, 429, { error: 'För många anrop' }, { 'Retry-After': '60' });
  const send = (e, state) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', 'X-Cache': state });
    res.end(e.body);
  };
  const now = Date.now();
  if (stopIndex && now - stopIndex.ts < STOP_INDEX_TTL) return send(stopIndex, 'HIT');
  const staleOk = stopIndex && now - stopIndex.ts < STOP_INDEX_STALE;
  if (now - stopIndexBad < 60_000) {
    return staleOk ? send(stopIndex, 'STALE') : json(res, 502, { error: 'Hållplatslistan kunde inte hämtas, försök igen om en stund' });
  }
  if (!stopIndexInflight) {
    stopIndexInflight = buildStopIndex().finally(() => { stopIndexInflight = null; });
  }
  try {
    stopIndex = { ts: Date.now(), body: await stopIndexInflight };
    return send(stopIndex, 'MISS');
  } catch (e) {
    stopIndexBad = Date.now();
    console.warn('[stop-index]', e.message);
    return staleOk ? send(stopIndex, 'STALE') : json(res, 502, { error: 'Hållplatslistan kunde inte hämtas, försök igen om en stund' });
  }
}

// ── Server ─────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Password');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  let parsed;
  try { parsed = new URL(req.url, 'http://localhost'); }
  catch(e) { return json(res, 400, { error: 'Ogiltig URL' }); }
  const parts   = parsed.pathname.replace(/^\//, '').split('/');
  const method  = req.method;

  // ── GET /healthz — för Docker healthcheck (ingen data) ──
  if (method === 'GET' && parts[0] === 'healthz') {
    return json(res, 200, { ok: true });
  }

  // ── GET /api/stop-index — hållplatser + trafikslag (cache 24 h) ──
  if (parts[0] === 'stop-index' && !parts[1]) return handleStopIndex(req, res);

  // ── GET /api/stop-lines/:id — alla linjer vid en hållplats (prognos 20 h + minne) ──
  if (parts[0] === 'stop-lines' && parts[1] && !parts[2]) return handleStopLines(req, res, parts[1]);

  // ── GET /api/proxy?url=... — Trafiklab/SL via cache + gränser ──
  if (parts[0] === 'proxy' && !parts[1]) return handleProxy(req, res, parsed);

  // ── GET /api/kiosks — bara för admin (listar kundernas kiosker) ──
  // Huvudnyckeln ser alla, en kundnyckel bara sin egen kiosk.
  if (method === 'GET' && parts[0] === 'kiosks' && !parts[1]) {
    const who = requireAuth(req, res, { anyRole: true });
    if (!who) return;
    const all = listKiosks();
    return json(res, 200, who.role === 'master' ? all : all.filter(k => k.slug === who.slug).map(({ hasKey, ...k }) => k));
  }

  // ── GET /api/whoami — vem är jag? (för inloggningen i admin) ──
  if (method === 'GET' && parts[0] === 'whoami' && !parts[1]) {
    const who = requireAuth(req, res, { anyRole: true });
    if (!who) return;
    return json(res, 200, who);
  }

  // ── POST /api/kiosk — create new ────────────────────────
  if (method === 'POST' && parts[0] === 'kiosk' && !parts[1]) {
    if (!requireAuth(req, res, { masterOnly: true })) return;
    try {
      const body = JSON.parse(await readBody(req));
      checkStops(body); checkHours(body);
      const slug = (body.slug || '').toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_-]/g, '');
      if (!slugOk(slug)) return json(res, 400, { error: 'Ogiltigt slug' });
      const dir = path.join(DATA_DIR, slug);
      if (fs.existsSync(dir)) return json(res, 409, { error: 'Kiosk finns redan' });
      const cfg = { ...defaultConfig(slug), ...body, slug };
      writeJSON(path.join(dir, 'config.json'), cfg);
      writeJSON(path.join(dir, 'info.json'), defaultInfo());
      console.log(`[api] Ny kiosk: ${slug}`);
      return json(res, 201, { slug, ok: true });
    } catch(e) { return json(res, 400, { error: e.message }); }
  }

  // ── Routes that require :slug ────────────────────────────
  if (parts[0] === 'kiosk' && parts[1]) {
    const slug    = parts[1];
    const sub     = parts[2]; // config | info | logo
    const dir     = path.join(DATA_DIR, slug);
    const cfgFile = path.join(dir, 'config.json');
    const infoFile= path.join(dir, 'info.json');

    if (!slugOk(slug)) return json(res, 400, { error: 'Ogiltigt slug' });

    // GET config
    if (method === 'GET' && sub === 'config') {
      const cfg = readJSON(cfgFile);
      if (!cfg) return json(res, 404, { error: 'Kiosk finns inte' });
      return json(res, 200, cfg);
    }

    // GET info
    if (method === 'GET' && sub === 'info') {
      const info = readJSON(infoFile, defaultInfo());
      return json(res, 200, info);
    }

    // PUT config
    if (method === 'PUT' && sub === 'config') {
      const who = requireAuth(req, res, { slug });
      if (!who) return;
      try {
        const body = JSON.parse(await readBody(req, who.role === 'master' ? 2_000_000 : 200_000));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Måste vara ett objekt');
        // Kunder får inte röra interna fält (logotypsfilen sätts bara via logo-uppladdningen)
        if (who.role !== 'master') for (const k of ['slug', 'proxy', 'logoFile', 'logoExt']) delete body[k];
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        checkStops(body); checkHours(body);
        const existing = readJSON(cfgFile, defaultConfig(slug));
        writeJSON(cfgFile, { ...existing, ...body, slug });
        console.log(`[api] Config sparad: ${slug}`);
        return json(res, 200, { ok: true });
      } catch(e) { return json(res, 400, { error: e.message }); }
    }

    // PUT info
    if (method === 'PUT' && sub === 'info') {
      if (!requireAuth(req, res, { slug })) return;
      try {
        const body = JSON.parse(await readBody(req));
        if (!Array.isArray(body)) throw new Error('Måste vara array');
        for (const it of body) {
          if (typeof it.tag !== 'string' || typeof it.text !== 'string')
            throw new Error('Varje item kräver tag och text');
        }
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        writeJSON(infoFile, body);
        console.log(`[api] Info sparad: ${slug} (${body.length} items)`);
        return json(res, 200, { ok: true });
      } catch(e) { return json(res, 400, { error: e.message }); }
    }

    // POST logo — base64 encoded SVG or PNG
    if (method === 'POST' && sub === 'logo') {
      if (!requireAuth(req, res, { slug })) return;
      try {
        const body = JSON.parse(await readBody(req));
        const { data, type } = body; // type: 'svg' | 'png' | 'webp'
        if (!data || !type) throw new Error('Saknar data eller type');

        let ext, finalData;
        if (type === 'svg') {
          // Normalise SVG
          const svgText = Buffer.from(data, 'base64').toString('utf8');
          finalData = Buffer.from(normaliseSVG(svgText)).toString('base64');
          ext = 'svg';
        } else if (type === 'png' || type === 'webp' || type === 'jpeg' || type === 'jpg') {
          finalData = data;
          ext = type === 'jpeg' ? 'jpg' : type;
        } else {
          throw new Error('Ogiltigt filformat — accepterar svg, png, webp');
        }

        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const logoFile = path.join(dir, `logo.${ext}`);

        // Remove old logos
        ['svg','png','webp','jpg'].forEach(e => {
          const f = path.join(dir, `logo.${e}`);
          if (fs.existsSync(f)) fs.unlinkSync(f);
        });

        fs.writeFileSync(logoFile, Buffer.from(finalData, 'base64'));

        // Update config with logo path
        const cfg = readJSON(cfgFile, defaultConfig(slug));
        cfg.logoFile = `logo.${ext}`;
        cfg.logoExt  = ext;
        writeJSON(cfgFile, cfg);

        console.log(`[api] Logo sparad: ${slug}/logo.${ext}`);
        return json(res, 200, { ok: true, file: `logo.${ext}`, data: finalData, ext });
      } catch(e) { return json(res, 400, { error: e.message }); }
    }

    // GET logo
    if (method === 'GET' && sub === 'logo') {
      const cfg = readJSON(cfgFile, {});
      const ext = cfg.logoExt;
      if (!ext || !['svg', 'png', 'webp', 'jpg'].includes(ext)) return json(res, 404, { error: 'Ingen logotyp uppladdad' });
      const logoFile = path.join(dir, `logo.${ext}`);
      if (!fs.existsSync(logoFile)) return json(res, 404, { error: 'Logofil saknas' });
      const mime = ext === 'svg' ? 'image/svg+xml' : ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'max-age=3600', 'Access-Control-Allow-Origin': '*' });
      fs.createReadStream(logoFile).pipe(res);
      return;
    }

    // POST key — skapa/återställ kundnyckel (visas bara här, sparas som hash)
    if (method === 'POST' && sub === 'key') {
      if (!requireAuth(req, res, { masterOnly: true })) return;
      if (!fs.existsSync(cfgFile)) return json(res, 404, { error: 'Kiosk finns inte' });
      const key = `${slug}.${crypto.randomBytes(24).toString('base64url')}`;
      writeJSON(keyFile(slug), { hash: keyHash(key), created: new Date().toISOString() });
      console.log(`[api] Ny kundnyckel: ${slug}`);
      return json(res, 200, { ok: true, key });
    }

    // DELETE key — spärra kundens åtkomst
    if (method === 'DELETE' && sub === 'key') {
      if (!requireAuth(req, res, { masterOnly: true })) return;
      try { fs.unlinkSync(keyFile(slug)); } catch(e) {}
      console.log(`[api] Kundnyckel borttagen: ${slug}`);
      return json(res, 200, { ok: true });
    }

    // DELETE kiosk
    if (method === 'DELETE' && !sub) {
      if (!requireAuth(req, res, { masterOnly: true })) return;
      if (!fs.existsSync(dir)) return json(res, 404, { error: 'Kiosk finns inte' });
      fs.rmSync(dir, { recursive: true, force: true });
      console.log(`[api] Kiosk borttagen: ${slug}`);
      return json(res, 200, { ok: true });
    }
  }

  json(res, 404, { error: 'Not found' });
});

server.listen(PORT, () => {
  console.log(`✅ slkiosk proxy+api på port ${PORT}`);
  console.log(`   DATA_DIR: ${DATA_DIR}`);
  console.log('   ADMIN_PW: *** (satt)');
});
