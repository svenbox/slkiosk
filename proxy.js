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

// Kontrollerar admin-lösenordet. Skriver själv svaret (401/429) och returnerar
// false om anropet ska avbrytas. Felaktiga försök räknas per IP.
function requireAuth(req, res) {
  const ip = clientIp(req);
  if (authFailLimiter.blocked(ip)) {
    json(res, 429, { error: 'För många felaktiga försök — vänta en stund' }, { 'Retry-After': '900' });
    return false;
  }
  const given = req.headers['x-admin-password'];
  if (typeof given === 'string' && pwMatches(given)) return true;
  authFailLimiter.take(ip);
  json(res, 401, { error: 'Ej autentiserad' });
  return false;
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
      .filter(d => fs.statSync(path.join(DATA_DIR, d)).isDirectory())
      .map(slug => {
        const cfg = readJSON(path.join(DATA_DIR, slug, 'config.json'), {});
        return { slug, brandname: cfg.brandname || slug, accent: cfg.accent || '#1a2535' };
      });
  } catch(e) { return []; }
}

const MAX_STOPS = 4;
function checkStops(body) {
  if (body && Array.isArray(body.stops) && body.stops.length > MAX_STOPS)
    throw new Error(`Max ${MAX_STOPS} hållplatser per kiosk`);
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

  if (result.status === 200) {
    proxyCache.set(cacheKey, { good: result, bad: null });
    if (proxyCache.size > PROXY_CACHE_MAX) proxyCache.delete(proxyCache.keys().next().value);
    return sendProxied(res, result, 'MISS');
  }
  console.warn(`[proxy] ${route.host}${target.pathname} ← ${result.status}`);
  proxyCache.set(cacheKey, { good: entry.good || null, bad: result });
  return staleOk(entry) ? sendProxied(res, entry.good, 'STALE') : sendProxied(res, result, 'ERR');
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

  // ── GET /api/proxy?url=... — Trafiklab/SL via cache + gränser ──
  if (parts[0] === 'proxy' && !parts[1]) return handleProxy(req, res, parsed);

  // ── GET /api/kiosks — bara för admin (listar kundernas kiosker) ──
  if (method === 'GET' && parts[0] === 'kiosks' && !parts[1]) {
    if (!requireAuth(req, res)) return;
    return json(res, 200, listKiosks());
  }

  // ── POST /api/kiosk — create new ────────────────────────
  if (method === 'POST' && parts[0] === 'kiosk' && !parts[1]) {
    if (!requireAuth(req, res)) return;
    try {
      const body = JSON.parse(await readBody(req));
      checkStops(body);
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
      if (!requireAuth(req, res)) return;
      try {
        const body = JSON.parse(await readBody(req));
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        checkStops(body);
        const existing = readJSON(cfgFile, defaultConfig(slug));
        writeJSON(cfgFile, { ...existing, ...body, slug });
        console.log(`[api] Config sparad: ${slug}`);
        return json(res, 200, { ok: true });
      } catch(e) { return json(res, 400, { error: e.message }); }
    }

    // PUT info
    if (method === 'PUT' && sub === 'info') {
      if (!requireAuth(req, res)) return;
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
      if (!requireAuth(req, res)) return;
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
      if (!ext) return json(res, 404, { error: 'Ingen logotyp uppladdad' });
      const logoFile = path.join(dir, `logo.${ext}`);
      if (!fs.existsSync(logoFile)) return json(res, 404, { error: 'Logofil saknas' });
      const mime = ext === 'svg' ? 'image/svg+xml' : ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'max-age=3600', 'Access-Control-Allow-Origin': '*' });
      fs.createReadStream(logoFile).pipe(res);
      return;
    }

    // DELETE kiosk
    if (method === 'DELETE' && !sub) {
      if (!requireAuth(req, res)) return;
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
