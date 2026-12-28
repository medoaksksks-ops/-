/*
 * Drosak App API + HLS Proxy
 * الإصدار v2.1.0
 *
 * الجديد في v2.1.0:
 *  - الداتا (المواد/المدرسين/الفصول/المحاضرات/تفاصيل المحاضرة) بتتحفظ في Firebase (FIREBASE_URL) وبتتقدّم منه على طول.
 *    المصدر بيتكلّم معاه بس لو الداتا مش موجودة أو المستخدم داس «تحديث» (?refresh=1) لنفس الداتا دي بس.
 *    لو المصدر وقع بيفضل الموقع شغال بآخر نسخة محفوظة (_source: firebase/stale).
 *  - حماية: تحديث نفس الداتا مش أسرع من مرة كل 20 ثانية مهما كان عدد اللي داسوا تحديث.
 *
 * الجديد في v2.0.0:
 *  - جلسة مشتركة: لو أكتر من مستخدم طلبوا نفس المحاضرة/الجزء في نفس الوقت (أو خلال 10 دقايق)
 *    السيرفر بيكلّم المصدر مرة واحدة بس ويدّي الكل نفس الجلسة (single-flight + cache).
 *  - كاش في الذاكرة للـ playlists والمقاطع (segments) في الـ HLS proxy: 5 مستخدمين = طلب واحد للمصدر.
 *  - إعادة كتابة صح لروابط m3u8 (KEY / MAP / MEDIA كمان مش بس المقاطع).
 *  - تحميل من السيرفر: GET /api/download?lesson_id=..&part=..&quality=720&format=mp4|ts
 *    (mp4 بيحتاج ffmpeg على السيرفر، ولو مش موجود بينزل .ts تلقائياً).
 *  - مهلة (timeout) وإعادة محاولة على الطلبات للمصدر + بيرجع القديم من الكاش لو المصدر وقع.
 *  - بيرجع duration لو متاحة، وكل الردود فيها رقم الإصدار.
 */
const express = require('express');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const VERSION = '2.4.0';
const crypto = require('node:crypto');
const app = express();
const PORT = process.env.PORT || 3000;

const BASE_ORIGIN = process.env.UPSTREAM_ORIGIN || 'https://drosak-app.pages.dev';
const EMBED_REFERER = process.env.EMBED_REFERER || 'https://vidmoly.biz/';
// مهم: الأفضل تحط الكوكي في متغير DROSAK_COOKIE على Railway وتشيل القيمة الافتراضية دي من الكود.
const DEFAULT_COOKIE =
  'dd=9f09b494925579a295ced39436fcd73bceea; ds=eyJzIjoiMDdhN2VkNzc4OTIyZDZhNWRmMjEyOWNmOTE3YSIsImQiOiI5ZjA5YjQ5NDkyNTU3OWEyOTVjZWQzOTQzNmZjZDczYmNlZWEiLCJrIjowLCJpIjoxNzk4NDUwODE3NTk3LCJlIjoxNzk4NDk0MDE3NTk3LCJuIjoiNmQ4ZjUyMWQ4OWY3In0.pbUPoOu_DvXuvQe19eQ-8ZfFWw5EC_wIkYeCMblZA2k';
const COOKIE_HEADER = process.env.DROSAK_COOKIE || DEFAULT_COOKIE;

const BASE_HEADERS = {
  'sec-ch-ua-platform': '"Android"',
  'user-agent':
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36',
  'sec-ch-ua': '"Google Chrome";v="159", "Not/A)Brand";v="8", "Chromium";v="159"',
  'content-type': 'application/json',
  'sec-ch-ua-mobile': '?1',
  accept: '*/*',
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
  'accept-language': 'ar-EG,ar;q=0.9,en-EG;q=0.8,en-US;q=0.7,en;q=0.6',
  cookie: COOKIE_HEADER
};

let muxjs = null; try { muxjs = require('mux.js'); } catch { /* اختياري: npm i mux.js */ }
const HAS_MUX = !!(muxjs && muxjs.mp4 && muxjs.mp4.Transmuxer);
const HAS_FFMPEG = (() => {
  try { return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0; } catch { return false; }
})();

// ---------- CORS مفتوح ----------
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, Accept, Origin, Range');
  res.setHeader('Access-Control-Expose-Headers', '*');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('X-Server-Version', VERSION);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});
app.use(express.json());

// ---------- كاش + single-flight ----------
const cache = new Map(); // key -> { expiresAt, data }
const inflight = new Map(); // key -> Promise (طلبات شغالة دلوقتي، الكل بيشاركها)
const TTL_MS = 5 * 60 * 1000;
const PLAY_TTL_MS = 10 * 60 * 1000;
const STALE_MS = 60 * 60 * 1000; // لو المصدر وقع نرجّع نسخة قديمة لحد ساعة

// بيشغّل fn مرة واحدة بس لكل key مهما كان عدد الطلبات المتزامنة
function once(key, fn) {
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => { try { return await fn(); } finally { inflight.delete(key); } })();
  inflight.set(key, p);
  return p;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of cache) if (v.expiresAt + STALE_MS < now) cache.delete(k);
}, 60 * 1000).unref();

// ---------- تحكم في التزامن للمصدر ----------
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 4);
let activeRequests = 0;
const waitQueue = [];
async function runLimited(fn) {
  if (activeRequests >= MAX_CONCURRENT) await new Promise((resolve) => waitQueue.push(resolve));
  activeRequests++;
  try { return await fn(); }
  finally { activeRequests--; const next = waitQueue.shift(); if (next) next(); }
}

function resolveUrl(pathOrUrl, base = BASE_ORIGIN) {
  if (!pathOrUrl) return '';
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  return `${base}/${String(pathOrUrl).replace(/^\/+/, '')}`;
}

async function fetchRetry(url, init = {}, tries = 3, timeoutMs = 20000) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (r.status >= 500 && i < tries - 1) { last = new Error('HTTP ' + r.status); await new Promise((s) => setTimeout(s, 300 * (i + 1))); continue; }
      return r;
    } catch (e) { last = e; if (i < tries - 1) await new Promise((s) => setTimeout(s, 300 * (i + 1))); }
  }
  throw last;
}

async function drosakFetch(pathWithQuery, options = {}) {
  return runLimited(async () => {
    const url = `${BASE_ORIGIN}${pathWithQuery}`;
    const headers = { ...BASE_HEADERS, ...(options.headers || {}) };
    if (options.method === 'POST') { headers.origin = BASE_ORIGIN; headers.referer = `${BASE_ORIGIN}/`; }
    const res = await fetchRetry(url, { method: options.method || 'GET', headers, body: options.body }, options.method === 'POST' ? 1 : 2);
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`رد غير صالح من المصدر (HTTP ${res.status})`); }
    if (!res.ok || json?.ok === false) throw new Error(json?.error || `فشل الطلب من المصدر (HTTP ${res.status})`);
    return json;
  });
}

// ---------- Firebase (تخزين دايم للداتا) ----------
const FB = String(process.env.FIREBASE_URL || '').replace(/\/+$/, '');
const FB_AUTH = process.env.FIREBASE_AUTH || '';
const FB_ROOT = process.env.FIREBASE_ROOT || 'drosak';
const fbPath = (k) => `${FB_ROOT}/${crypto.createHash('sha1').update(k).digest('hex')}`;
const fbUrl = (p) => `${FB}/${p}.json${FB_AUTH ? `?auth=${encodeURIComponent(FB_AUTH)}` : ''}`;
async function fbGet(k) {
  if (!FB) return null;
  try {
    const r = await fetch(fbUrl(fbPath(k)), { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.data ? j : null;
  } catch { return null; }
}
function fbPut(k, data) {
  if (!FB) return;
  fetch(fbUrl(fbPath(k)), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ k, at: Date.now(), data }), signal: AbortSignal.timeout(15000) })
    .catch((e) => console.warn('firebase put failed:', e.message));
}
const lastRefresh = new Map(); // key -> وقت آخر تحديث من المصدر
const REFRESH_GAP_MS = Number(process.env.REFRESH_GAP_SEC || 20) * 1000;
const meta = (data, source, at) => ({ ...data, _source: source, _fetchedAt: at || null });

// persist=true: الداتا بتتحفظ في Firebase وبتتقدّم منه. refresh=1 بيحدّثها من المصدر (لنفس المفتاح بس).
async function cachedGet(cacheKey, pathWithQuery, forceRefresh = false, ttl = TTL_MS, persist = false) {
  const now = Date.now();
  const hit = cache.get(cacheKey);
  const gapOk = !lastRefresh.has(cacheKey) || now - lastRefresh.get(cacheKey) > REFRESH_GAP_MS;
  const mustFetch = forceRefresh && (gapOk || !hit);
  if (hit && hit.expiresAt > now && !mustFetch) return persist ? meta(hit.data, hit.src || 'memory', hit.at) : hit.data;
  return once('get:' + cacheKey, async () => {
    let stored = null;
    if (persist && !mustFetch) {
      stored = await fbGet(cacheKey);
      if (stored) { cache.set(cacheKey, { expiresAt: Date.now() + ttl, data: stored.data, src: 'firebase', at: stored.at }); return meta(stored.data, 'firebase', stored.at); }
    }
    try {
      lastRefresh.set(cacheKey, Date.now());
      const data = await drosakFetch(pathWithQuery, { method: 'GET' });
      const at = Date.now();
      cache.set(cacheKey, { expiresAt: at + ttl, data, src: 'upstream', at });
      if (persist) fbPut(cacheKey, data);
      return persist ? meta(data, 'upstream', at) : data;
    } catch (e) {
      if (persist) { stored = stored || (await fbGet(cacheKey)); if (stored) return meta(stored.data, 'stale', stored.at); }
      if (hit && hit.expiresAt + STALE_MS > Date.now()) return persist ? meta(hit.data, 'stale', hit.at) : hit.data;
      throw e;
    }
  });
}

// ---------- كاش المحتوى (playlists + مقاطع) في الذاكرة ----------
const MEDIA_MAX_BYTES = Number(process.env.MEDIA_CACHE_MB || 256) * 1024 * 1024;
const SEG_TTL_MS = 10 * 60 * 1000;
const PL_TTL_MS = 3 * 60 * 1000;
const media = new Map(); // url -> { buf, type, expiresAt, size }
let mediaBytes = 0;

function mediaPut(url, buf, type, ttl) {
  if (buf.length > 12 * 1024 * 1024) return;
  const old = media.get(url);
  if (old) { mediaBytes -= old.size; media.delete(url); }
  media.set(url, { buf, type, expiresAt: Date.now() + ttl, size: buf.length });
  mediaBytes += buf.length;
  for (const [k, v] of media) { // الأقدم الأول (Map بيحافظ على ترتيب الإدخال)
    if (mediaBytes <= MEDIA_MAX_BYTES && v.expiresAt > Date.now()) break;
    if (k === url) continue;
    media.delete(k); mediaBytes -= v.size;
  }
}

const upstreamHeaders = () => ({ 'user-agent': BASE_HEADERS['user-agent'], origin: BASE_ORIGIN, referer: EMBED_REFERER });

// بيجيب من المصدر مرة واحدة حتى لو 5 مستخدمين طلبوا نفس الرابط
async function getMedia(url) {
  const hit = media.get(url);
  if (hit && hit.expiresAt > Date.now()) return hit;
  return once('media:' + url, async () => {
    const r = await runLimited(() => fetchRetry(url, { headers: upstreamHeaders() }, 3, 25000));
    if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
    const type = r.headers.get('content-type') || '';
    const buf = Buffer.from(await r.arrayBuffer());
    const isPl = /\.m3u8/i.test(new URL(url).pathname) || /mpegurl/i.test(type);
    mediaPut(url, buf, type, isPl ? PL_TTL_MS : SEG_TTL_MS);
    return media.get(url) || { buf, type };
  });
}

// ---------- m3u8 ----------
const proxify = (abs) => `/api/hls-proxy?url=${encodeURIComponent(abs)}`;

function rewritePlaylist(text, baseUrl) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) {
        // KEY / MAP / MEDIA / I-FRAME: لازم نعدّل URI="..." جوه التاج
        return line.replace(/URI="([^"]+)"/gi, (_, u) => `URI="${proxify(new URL(u, baseUrl).toString())}"`);
      }
      return proxify(new URL(t, baseUrl).toString());
    })
    .join('\n');
}

function parseMasterPlaylist(content, baseUrl) {
  const lines = content.split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const attrs = line.slice('#EXT-X-STREAM-INF:'.length);
    const programIdMatch = attrs.match(/PROGRAM-ID=([^,]+)/i);
    const bwMatch = attrs.match(/BANDWIDTH=(\d+)/i);
    const resMatch = attrs.match(/RESOLUTION=([^\s,]+)/i);
    const fpsMatch = attrs.match(/FRAME-RATE=([^\s,]+)/i);
    const codecsMatch = attrs.match(/CODECS="([^"]+)"/i);
    let uri = '';
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j].trim();
      if (!next) continue;
      if (!next.startsWith('#')) { uri = new URL(next, baseUrl).toString(); i = j; }
      break;
    }
    if (uri) {
      const height = resMatch ? Number(String(resMatch[1]).split('x')[1]) || null : null;
      variants.push({
        programId: programIdMatch ? programIdMatch[1] : null,
        bandwidth: bwMatch ? Number(bwMatch[1]) : null,
        resolution: resMatch ? resMatch[1] : null,
        height,
        frameRate: fpsMatch ? Number(fpsMatch[1]) : null,
        codecs: codecsMatch ? codecsMatch[1] : null,
        url: uri
      });
    }
  }
  return variants;
}

// مدة الفيديو الحقيقية من الـ media playlist (مجموع EXTINF)
function playlistDuration(text) {
  let s = 0;
  for (const m of text.matchAll(/#EXTINF:([\d.]+)/g)) s += parseFloat(m[1]) || 0;
  return Math.round(s);
}

async function extractMasterM3u8FromEmbed(embedUrl) {
  const res = await runLimited(() =>
    fetchRetry(embedUrl, {
      headers: {
        'user-agent': BASE_HEADERS['user-agent'],
        referer: `${BASE_ORIGIN}/`,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': BASE_HEADERS['accept-language']
      }
    }, 2)
  );
  if (!res.ok) throw new Error(`تعذر فتح صفحة المشغل (HTTP ${res.status})`);
  const html = await res.text();
  const matches = [...html.matchAll(/https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*/gi)].map((m) =>
    m[0].replace(/\\u0026/g, '&').replace(/\\\//g, '/')
  );
  if (!matches.length) return { embedUrl, masterUrl: null, streams: [], duration: null };

  const masterUrl = matches.find((u) => u.includes('master.m3u8')) || matches[0];
  let streams = [], duration = null;
  try {
    const m = await getMedia(masterUrl);
    streams = parseMasterPlaylist(m.buf.toString('utf8'), masterUrl);
    if (streams[0]) { // المدة من أول جودة
      try { duration = playlistDuration((await getMedia(streams[0].url)).buf.toString('utf8')) || null; } catch { /* اختياري */ }
    }
  } catch { /* نكتفي بـ masterUrl */ }
  return { embedUrl, masterUrl, streams, duration };
}

// ---------- جلسة التشغيل المشتركة ----------
async function getPlaySession(lesson_id, part, extractHls = true, refresh = false) {
  const cacheKey = `play:${lesson_id}:${part}:${extractHls ? 'hls' : 'raw'}`;
  const hit = cache.get(cacheKey);
  if (!refresh && hit && hit.expiresAt > Date.now()) return { ...hit.data, shared: true };

  return once(cacheKey, async () => {
    const fkey = `${lesson_id}:${part}`, fixed = !refresh && fixedLinks.get(fkey), stored = fixedLinks.get(fkey);
    let playData = null, upErr = null;
    if (fixed) playData = { ok: true, url: fixed.url, part, kind: 'embed' };
    else { try { playData = await drosakFetch('/api/play', { method: 'POST', body: JSON.stringify({ lesson_id, part }) }); } catch (e) { upErr = e; } }
    let resolvedUrl = playData?.url || '';
    if (!resolvedUrl && playData?.token) {
      try { const resolved = await cachedGet(`resolve:${playData.token}`, `/api/resolve/${encodeURIComponent(playData.token)}`, refresh, PLAY_TTL_MS); resolvedUrl = resolved?.url || ''; } catch (e) { upErr = upErr || e; }
    }
    // v2.4.0: الجلسة/الكوكي خلصت؟ استخدم الرابط الجاهز المخزّن في قاعدة البيانات بدل ما يفشل
    if (!resolvedUrl && stored && stored.url) { resolvedUrl = stored.url; playData = { ok: true, url: stored.url, part, kind: 'embed' }; }
    else if (!resolvedUrl && upErr) throw upErr;
    let hls = { masterUrl: null, streams: [], duration: null };
    if (extractHls && resolvedUrl) {
      try { hls = await extractMasterM3u8FromEmbed(resolvedUrl); } catch { /* نرجع embedUrl */ }
    }
    const payload = {
      ok: true,
      lesson_id,
      part: playData?.part ?? part,
      kind: playData?.kind || 'embed',
      token: playData?.token || null,
      url: resolvedUrl,
      masterUrl: hls.masterUrl,
      streams: hls.streams,
      duration: hls.duration,
      proxyMasterUrl: hls.masterUrl ? proxify(hls.masterUrl) : null,
      createdAt: Date.now()
    };
    cache.set(cacheKey, { expiresAt: Date.now() + PLAY_TTL_MS, data: payload });
    return payload;
  });
}

const wrap = (fn) => async (req, res) => { try { await fn(req, res); } catch (err) { if (!res.headersSent) res.status(err.status && err.status < 600 ? 502 : 502).json({ ok: false, error: err.message }); else res.end(); } };
// ---------- سحب مادة كاملة وتخزين رابط كل فيديو الثابت في Firebase ----------
// الرابط الثابت = اللي بيرجع من /api/play بالشكل {"ok":true,"url":"https://vidmoly.biz/embed-xxxx.html"}
const PULL_SECRET = process.env.PULL_SECRET || '';
const PULL_ROOT = `${FB_ROOT}_pull`;
const fixedLinks = new Map();        // "lessonId:part" -> { url, at }
const pullTrees = new Map();         // subject -> tree
const pullJobs = new Map();          // subject -> حالة الشغل
const fbKey = (x) => String(x).replace(/[.$#\[\]\/]/g, '_');
const subjKey = (subject) => crypto.createHash('sha1').update(String(subject)).digest('hex').slice(0, 16);
const fbReq = (path, method, body) => fetch(`${FB}/${path}.json${FB_AUTH ? `?auth=${encodeURIComponent(FB_AUTH)}` : ''}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) });
async function loadPulled() {
  if (!FB) return;
  try {
    const r = await fbReq(PULL_ROOT, 'GET'); if (!r.ok) return; const j = await r.json(); if (!j) return;
    for (const sj of Object.values(j)) {
      if (sj.tree && sj.subject) pullTrees.set(sj.subject, sj.tree);
      for (const k of Object.keys(sj.frozen || {})) frozenCh.add(String(k));
      for (const [k, v] of Object.entries(sj.videos || {})) if (v && v.url) fixedLinks.set(v.key || k, { url: v.url, at: v.at });
    }
    console.log(`loaded ${fixedLinks.size} stored video links from firebase`);
  } catch (e) { console.warn('loadPulled failed:', e.message); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const frozenCh = new Set();           // كورسات اتقفلت (خلصت ومش هتتحدّث تاني)
let pullBusy = null;                  // سحب واحد بس في المرة عشان منضغطش على السيرفر التاني
const chaptersOf = (c) => (c.groups || []).flatMap((g) => g.chapters || []).concat(c.chapters || []);
// opts: { teacher, chapters:[ids], freeze, force }
async function runPull(subject, job, opts = {}) {
  const delay = Number(process.env.PULL_DELAY_MS || 700), CONC = Math.min(3, Number(process.env.PULL_CONC || 1));
  const sk = subjKey(subject), tree = pullTrees.get(subject) || { subject, teachers: [] }, pending = [];
  const want = opts.chapters && opts.chapters.length ? new Set(opts.chapters.map(String)) : null;
  job.skipped = 0;
  try {
    const t = await cachedGet(`teachers:${subject}`, `/api/nav/teachers?subject=${encodeURIComponent(subject)}`, true, TTL_MS, true);
    for (const te of (t.teachers || [])) {
      if (opts.teacher && String(te.id) !== String(opts.teacher)) continue;
      let tn = tree.teachers.find((x) => String(x.id) === String(te.id)); if (!tn) { tn = { id: te.id, name: te.name, chapters: [] }; tree.teachers.push(tn); }
      const c = await cachedGet(`chapters:${subject}:${te.id}`, `/api/nav/chapters?subject=${encodeURIComponent(subject)}&teacher=${encodeURIComponent(te.id)}`, true, TTL_MS, true);
      for (const ch of chaptersOf(c)) {
        if (want && !want.has(String(ch.id))) continue;
        if (!opts.force && frozenCh.has(String(ch.id))) { job.skipped++; continue; }
        const cn = { id: ch.id, title: ch.title || ch.name, lessons: [], fail: 0 };
        const i = tn.chapters.findIndex((x) => String(x.id) === String(ch.id)); if (i >= 0) tn.chapters[i] = cn; else tn.chapters.push(cn);
        const l = await cachedGet(`lessons:${ch.id}`, `/api/nav/lessons?chapter=${encodeURIComponent(ch.id)}`, true, TTL_MS, true);
        for (const le of (l.lessons || [])) { const ln = { id: le.id, title: le.title, parts: [] }; cn.lessons.push(ln); pending.push({ ln, cn }); }
        await sleep(delay);
      }
    }
    job.total = pending.length; let idx = 0;
    const worker = async () => {
      while (idx < pending.length && !job.cancel) {
        const { ln, cn } = pending[idx++];
        try {
          const d = await cachedGet(`lesson:${ln.id}`, `/api/lesson?id=${encodeURIComponent(ln.id)}`, true, TTL_MS, true);
          const parts = (d.parts || []).filter((x) => !x.dead), batch = {};
          for (const pt of parts) {
            const key = `${ln.id}:${pt.i}`; let fx = fixedLinks.get(key);
            if (!fx) { const ps = await getPlaySession(ln.id, pt.i, false, true); if (ps && ps.url) { fx = { url: ps.url, at: Date.now() }; fixedLinks.set(key, fx); } await sleep(delay); }
            if (fx) { ln.parts.push({ i: pt.i, name: pt.name || '', url: fx.url }); batch[fbKey(key)] = { key, url: fx.url, at: fx.at }; job.videos++; } else { job.failed++; cn.fail++; }
          }
          if (FB && Object.keys(batch).length) await fbReq(`${PULL_ROOT}/${sk}/videos`, 'PATCH', batch).catch(() => {});
        } catch (e) { job.failed++; cn.fail++; job.lastError = e.message; }
        job.done++; await sleep(delay);
      }
    };
    await Promise.all(Array.from({ length: CONC }, worker));
    pullTrees.set(subject, tree);
    const fr = {};
    if (opts.freeze && !job.cancel) { const seen = new Set(); for (const { cn } of pending) { if (seen.has(cn.id)) continue; seen.add(cn.id); if (!cn.fail) { frozenCh.add(String(cn.id)); fr[fbKey(cn.id)] = 1; } } job.frozen = Object.keys(fr).length; }
    if (FB) await fbReq(`${PULL_ROOT}/${sk}`, 'PATCH', { subject, tree, at: Date.now() }).catch(() => {});
    if (FB && Object.keys(fr).length) await fbReq(`${PULL_ROOT}/${sk}/frozen`, 'PATCH', fr).catch(() => {});
    job.status = job.cancel ? 'cancelled' : 'done';
  } catch (e) { job.status = 'error'; job.error = e.message; }
  job.finishedAt = Date.now(); pullBusy = null;
}
// الأدمن = حساب المالك في ماي تيوب (التوكن بيتراجع مع سيرفر ماي تيوب نفسه، من غير أي متغير جديد). PULL_SECRET اختياري.
const AUTH_ORIGIN = process.env.AUTH_ORIGIN || 'https://web-production-fc57f0b5.up.railway.app';
const ownerCache = new Map();
async function isOwnerReq(req) {
  const sec = String(req.headers['x-pull-secret'] || req.query.key || '');
  if (PULL_SECRET && sec.length === PULL_SECRET.length && crypto.timingSafeEqual(Buffer.from(sec), Buffer.from(PULL_SECRET))) return true;
  const tk = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!/^[a-f0-9]{64}$/.test(tk)) return false;
  const ck = crypto.createHash('sha1').update(tk).digest('hex'), hit = ownerCache.get(ck);
  if (hit && hit.exp > Date.now()) return hit.ok;
  let ok = false;
  try { const r = await fetch(`${AUTH_ORIGIN}/admin/whoami`, { headers: { authorization: `Bearer ${tk}` }, signal: AbortSignal.timeout(8000) }); ok = r.ok; } catch { return false; }
  ownerCache.set(ck, { ok, exp: Date.now() + 60000 }); if (ownerCache.size > 200) ownerCache.clear();
  return ok;
}
app.get('/api/admin/check', wrap(async (req, res) => res.json({ ok: true, owner: await isOwnerReq(req), firebase: !!FB, mp4: HAS_FFMPEG || HAS_MUX })));
const pullAuthOld = (req, res) => {
  if (!PULL_SECRET) { res.status(403).json({ ok: false, error: 'السحب مقفول: ضيف PULL_SECRET في متغيرات Railway' }); return false; }
  const given = String(req.headers['x-pull-secret'] || req.query.key || '');
  const a = Buffer.from(given), b = Buffer.from(PULL_SECRET);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { res.status(401).json({ ok: false, error: 'السر غلط' }); return false; }
  return true;
};
// POST /api/pull?subject=الأحياء   (header x-pull-secret) — بيبدأ السحب في الخلفية
const pullStart = wrap(async (req, res) => {
  if (!(await isOwnerReq(req))) return res.status(403).json({ ok: false, error: 'للأدمن بس: سجّل دخول بحساب الأدمن في ماي تيوب' });
  const Q = Object.assign({}, req.query, req.body || {}), subject = String(Q.subject || '').trim();
  if (!subject) return res.status(400).json({ ok: false, error: 'subject مطلوب' });
  if (pullBusy) return res.status(409).json({ ok: false, error: `فيه سحب شغّال دلوقتي (${pullBusy})، استنى لحد ما يخلص` });
  const chapters = (Array.isArray(Q.chapters) ? Q.chapters : String(Q.chapters || '').split(',')).map((x) => String(x).trim()).filter(Boolean);
  const opts = { teacher: Q.teacher ? String(Q.teacher) : '', chapters, freeze: String(Q.freeze || '') === '1' || Q.freeze === true, force: String(Q.force || '') === '1' || Q.force === true };
  const job = { status: 'running', startedAt: Date.now(), total: 0, done: 0, videos: 0, failed: 0, opts };
  pullJobs.set(subject, job); pullBusy = subject; runPull(subject, job, opts);
  res.status(202).json({ ok: true, job, statusUrl: `/api/pull/status?subject=${encodeURIComponent(subject)}` });
});
app.post('/api/pull/cancel', wrap(async (req, res) => { if (!(await isOwnerReq(req))) return res.status(403).json({ ok: false }); const j = pullBusy && pullJobs.get(pullBusy); if (j) j.cancel = true; res.json({ ok: true, cancelling: !!j }); }));
app.get('/api/pull/teachers', wrap(async (req, res) => {   // المدرسين وكورساتهم وحالة كل كورس (للأدمن)
  if (!(await isOwnerReq(req))) return res.status(403).json({ ok: false, error: 'للأدمن بس' });
  const subject = String(req.query.subject || '').trim(); if (!subject) return res.status(400).json({ ok: false, error: 'subject مطلوب' });
  const t = await cachedGet(`teachers:${subject}`, `/api/nav/teachers?subject=${encodeURIComponent(subject)}`, true, TTL_MS, true), tree = pullTrees.get(subject), out = [];
  for (const te of (t.teachers || [])) {
    const c = await cachedGet(`chapters:${subject}:${te.id}`, `/api/nav/chapters?subject=${encodeURIComponent(subject)}&teacher=${encodeURIComponent(te.id)}`, true, TTL_MS, true);
    const tn = tree && tree.teachers.find((x) => String(x.id) === String(te.id));
    out.push({ id: te.id, name: te.name, chapters: chaptersOf(c).map((ch) => { const st = tn && tn.chapters.find((x) => String(x.id) === String(ch.id)); return { id: ch.id, title: ch.title || ch.name, frozen: frozenCh.has(String(ch.id)), stored: st ? st.lessons.length : 0 }; }) });
  }
  res.json({ ok: true, teachers: out, busy: pullBusy });
}));
app.post('/api/pull', pullStart);
app.get('/api/pull', pullStart);
app.get('/api/pull/status', wrap(async (req, res) => {
  const subject = String(req.query.subject || '').trim();
  if (!subject) return res.json({ ok: true, jobs: Object.fromEntries(pullJobs), stored: [...pullTrees.keys()], links: fixedLinks.size });
  res.json({ ok: true, job: pullJobs.get(subject) || null, stored: pullTrees.has(subject), links: fixedLinks.size });
}));
// الداتا المخزّنة (من غير ما نكلّم المصدر)
app.get('/api/stored', wrap(async (req, res) => {
  const subject = String(req.query.subject || '').trim();
  if (!subject) return res.json({ ok: true, subjects: [...pullTrees.keys()], links: fixedLinks.size });
  const tree = pullTrees.get(subject); if (!tree) return res.status(404).json({ ok: false, error: 'المادة دي لسه ما اتسحبتش' });
  res.json({ ok: true, ...tree });
}));
app.get('/api/stored/link', wrap(async (req, res) => {
  const fx = fixedLinks.get(`${String(req.query.lesson_id || '')}:${Number(req.query.part || 1)}`);
  if (!fx) return res.status(404).json({ ok: false, error: 'مفيش رابط محفوظ للجزء ده' });
  res.json({ ok: true, url: fx.url });
}));

// ---------- مسارات التصفح ----------

app.get('/api/nav/subjects', wrap(async (req, res) => {
  const raw = await cachedGet('subjects', '/api/nav/subjects', req.query.refresh === '1', TTL_MS, true);
  const subjects = Array.isArray(raw?.subjects) ? raw.subjects.map((s) => ({ ...s, imageUrl: resolveUrl(s.image) })) : [];
  res.json({ ...raw, subjects });
}));

app.get('/api/nav/teachers', wrap(async (req, res) => {
  const subject = String(req.query.subject || '').trim();
  if (!subject) return res.status(400).json({ ok: false, error: 'subject مطلوب' });
  const raw = await cachedGet(`teachers:${subject}`, `/api/nav/teachers?subject=${encodeURIComponent(subject)}`, req.query.refresh === '1', TTL_MS, true);
  const teachers = Array.isArray(raw?.teachers) ? raw.teachers.map((t) => ({ ...t, imageUrl: resolveUrl(t.image) })) : [];
  res.json({ ...raw, teachers });
}));

app.get('/api/nav/chapters', wrap(async (req, res) => {
  const subject = String(req.query.subject || '').trim();
  const teacher = String(req.query.teacher || '').trim();
  if (!subject || !teacher) return res.status(400).json({ ok: false, error: 'subject و teacher مطلوبان' });
  const raw = await cachedGet(
    `chapters:${subject}:${teacher}`,
    `/api/nav/chapters?subject=${encodeURIComponent(subject)}&teacher=${encodeURIComponent(teacher)}`,
    req.query.refresh === '1', TTL_MS, true
  );
  const groups = Array.isArray(raw?.groups)
    ? raw.groups.map((g) => ({
        ...g,
        imageUrl: resolveUrl(g.image),
        chapters: Array.isArray(g.chapters)
          ? g.chapters.map((c) => ({ ...c, imageUrl: resolveUrl(c.image), subjectImageUrl: resolveUrl(c.subject_image) }))
          : []
      }))
    : [];
  res.json({ ...raw, groups });
}));

app.get('/api/nav/lessons', wrap(async (req, res) => {
  const chapter = String(req.query.chapter || '').trim();
  if (!chapter) return res.status(400).json({ ok: false, error: 'chapter مطلوب' });
  const raw = await cachedGet(`lessons:${chapter}`, `/api/nav/lessons?chapter=${encodeURIComponent(chapter)}`, req.query.refresh === '1', TTL_MS, true);
  const lessons = Array.isArray(raw?.lessons)
    ? raw.lessons.map((l) => ({ ...l, chapterImageUrl: resolveUrl(l.ci), subjectImageUrl: resolveUrl(l.si) }))
    : [];
  res.json({ ...raw, lessons });
}));

app.get('/api/lesson', wrap(async (req, res) => {
  const id = String(req.query.id || '').trim();
  if (!id) return res.status(400).json({ ok: false, error: 'id مطلوب' });
  res.json(await cachedGet(`lesson:${id}`, `/api/lesson?id=${encodeURIComponent(id)}`, req.query.refresh === '1', TTL_MS, true));
}));

app.get('/api/resolve/:token', wrap(async (req, res) => {
  const token = String(req.params.token || '').trim();
  if (!token) return res.status(400).json({ ok: false, error: 'token مطلوب' });
  res.json(await cachedGet(`resolve:${token}`, `/api/resolve/${encodeURIComponent(token)}`, req.query.refresh === '1', PLAY_TTL_MS));
}));

// ---------- التشغيل (جلسة مشتركة بين كل المستخدمين) ----------
app.post('/api/play', wrap(async (req, res) => {
  const lesson_id = String(req.body?.lesson_id || '').trim();
  const part = Number(req.body?.part);
  const extractHls = req.body?.extract !== false;
  const refresh = req.body?.refresh === true;
  if (!lesson_id || !Number.isFinite(part) || part < 1) {
    return res.status(400).json({ ok: false, error: 'lesson_id و part صحيح مطلوبان' });
  }
  res.json(await getPlaySession(lesson_id, part, extractHls, refresh));
}));

// ---------- HLS Proxy (مع كاش وتوحيد الطلبات) ----------
app.get('/api/hls-proxy', wrap(async (req, res) => {
  const rawUrl = String(req.query.url || '').trim();
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return res.status(400).json({ ok: false, error: 'url غير صالح' });
  const targetUrl = new URL(rawUrl);
  let m;
  try { m = await getMedia(targetUrl.toString()); }
  catch (e) { return res.status(e.status || 502).json({ ok: false, error: e.message }); }

  const isPlaylist = targetUrl.pathname.endsWith('.m3u8') || /mpegurl/i.test(m.type || '');
  if (isPlaylist) {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(rewritePlaylist(m.buf.toString('utf8'), targetUrl.toString()));
  }
  if (m.type) res.setHeader('Content-Type', m.type);
  res.setHeader('Cache-Control', 'public, max-age=600');
  res.send(m.buf);
}));

// ---------- التحميل من السيرفر ----------
// GET /api/download?lesson_id=..&part=1&quality=720&format=mp4|ts
async function pickMediaPlaylist(session, quality) {
  if (!session.masterUrl) throw new Error('مفيش رابط HLS للجزء ده');
  const streams = (session.streams || []).slice().sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bandwidth || 0) - (a.bandwidth || 0));
  if (!streams.length) return session.masterUrl; // الرابط نفسه media playlist
  const q = Number(quality);
  const pick = q ? streams.find((s) => s.height === q) || streams.find((s) => s.height && s.height <= q) || streams[streams.length - 1] : streams[0];
  return pick.url;
}

app.get('/api/download', async (req, res) => {
  let aborted = false;
  res.on('close', () => { aborted = true; });
  try {
    const lesson_id = String(req.query.lesson_id || '').trim();
    const part = Number(req.query.part || 1);
    if (!lesson_id || !Number.isFinite(part) || part < 1) return res.status(400).json({ ok: false, error: 'lesson_id و part مطلوبان' });
    const session = await getPlaySession(lesson_id, part, true, false);
    const plUrl = await pickMediaPlaylist(session, req.query.quality);
    const plText = (await getMedia(plUrl)).buf.toString('utf8');
    if (/#EXT-X-STREAM-INF/.test(plText)) throw new Error('الـ playlist مش متوقع');
    if (/#EXT-X-KEY:(?!METHOD=NONE)/.test(plText)) throw new Error('الفيديو ده متشفّر ومينفعش يتحمّل من السيرفر');

    const segs = [];
    const initSeg = (plText.match(/#EXT-X-MAP:[^\n]*URI="([^"]+)"/) || [])[1];
    for (const line of plText.split(/\r?\n/)) { const t = line.trim(); if (t && !t.startsWith('#')) segs.push(new URL(t, plUrl).toString()); }
    if (!segs.length) throw new Error('مفيش مقاطع');

    const fmt = String(req.query.format || 'mp4').toLowerCase();
    const useFF = fmt === 'mp4' && HAS_FFMPEG, useMux = fmt === 'mp4' && !HAS_FFMPEG && HAS_MUX;
    if (fmt === 'mp4' && !useFF && !useMux) return res.status(501).json({ ok: false, error: 'السيرفر مش قادر يحوّل لـ MP4: ضيف ffmpeg (NIXPACKS_PKGS=ffmpeg) أو mux.js في package.json. وممكن تحمّل صيغة ts بـ format=ts' });
    const wantMp4 = useFF || useMux;
    const name = String(req.query.name || `lesson-${lesson_id}-p${part}`).replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 90) || 'lecture';
    const ext = wantMp4 ? 'mp4' : 'ts';
    res.setHeader('Content-Type', wantMp4 ? 'video/mp4' : 'video/mp2t');
    res.setHeader('Content-Disposition', `attachment; filename="lecture.${ext}"; filename*=UTF-8''${encodeURIComponent(name)}.${ext}`);
    res.setHeader('Cache-Control', 'no-store');

    let sink = res, ff = null, tx = null, txInit = false;
    if (useMux) {
      tx = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: false });
      tx.on('data', (sg) => { if (!txInit) { res.write(Buffer.from(sg.initSegment)); txInit = true; } res.write(Buffer.from(sg.data)); });
      sink = { write: (b) => { tx.push(new Uint8Array(b.buffer, b.byteOffset, b.length)); tx.flush(); return true; }, end: () => res.end(), once: () => {} };
    } else if (useFF) {
      // remux فقط (من غير إعادة ترميز): بيضبط المدة والـ timestamps صح
      ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] });
      ff.stdout.pipe(res);
      ff.on('error', () => { if (!res.writableEnded) res.end(); });
      ff.stdin.on('error', () => {});
      sink = ff.stdin;
    }
    const write = (buf) => new Promise((resolve) => { if (sink.write(buf)) resolve(); else sink.once('drain', resolve); });

    if (initSeg) await write((await getMedia(new URL(initSeg, plUrl).toString())).buf);
    // تنزيل بالتوازي (4) والكتابة بالترتيب
    const CONC = 4; let next = 0, emit = 0; const done = new Map();
    const worker = async () => {
      while (!aborted && next < segs.length) {
        const i = next++;
        done.set(i, (await getMedia(segs[i])).buf);
        while (done.has(emit)) { const b = done.get(emit); done.delete(emit); emit++; await write(b); }
        while (!aborted && done.size > 16) await new Promise((s) => setTimeout(s, 50));
      }
    };
    await Promise.all(Array.from({ length: CONC }, worker));
    if (useFF) ff.stdin.end(); else res.end();
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ ok: false, error: err.message });
    else res.end();
  }
});

// ---------- صفحة مشغّل (للفتح في نافذة جديدة) ----------
app.get('/player', (req, res) => {
  const lid = String(req.query.lesson_id || ''), part = Math.max(1, Number(req.query.part || 1) || 1), title = String(req.query.title || 'محاضرة').slice(0, 120);
  const esc = (x) => String(x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'unsafe-inline'; media-src 'self' blob:; connect-src 'self'; img-src data:");
  res.send(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>html,body{margin:0;height:100%;background:#000;color:#ddd;font-family:system-ui,sans-serif}video{width:100%;height:100%;background:#000}#m{position:fixed;inset:0;display:grid;place-items:center;text-align:center;padding:20px;pointer-events:none}small{position:fixed;bottom:4px;left:8px;opacity:.4;font-size:10px}</style></head>
<body><video id="v" controls autoplay playsinline></video><div id="m">جاري التحميل...</div><small>player v${VERSION}</small>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.8/dist/hls.min.js"></script>
<script>
(async()=>{const v=document.getElementById('v'),m=document.getElementById('m'),say=t=>{m.textContent=t;m.style.display=t?'grid':'none'};
try{const r=await fetch('/api/play',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({lesson_id:${JSON.stringify(lid)},part:${part}})});const j=await r.json();
if(!j.ok)throw new Error(j.error||'فشل');const u=j.proxyMasterUrl;if(!u)throw new Error('مفيش HLS للجزء ده');
if(v.canPlayType('application/vnd.apple.mpegurl')){v.src=u}else if(window.Hls&&Hls.isSupported()){const h=new Hls();h.loadSource(u);h.attachMedia(v);h.on(Hls.Events.ERROR,(e,d)=>{if(d.fatal)say('الفيديو مرضيش يشتغل. حدّث الصفحة.')})}else throw new Error('المتصفح مش بيدعم HLS');
v.addEventListener('playing',()=>say(''))}catch(e){say(e.message||'حصلت مشكلة')}})();
</script></body></html>`);
});

app.get('/', (req, res) => {
  res.json({
    ok: true,
    version: VERSION,
    upstream: BASE_ORIGIN,
    ffmpeg: HAS_FFMPEG,
    mux: HAS_MUX,
    mp4: HAS_FFMPEG || HAS_MUX,
    pull: true,
    storedLinks: fixedLinks.size,
    firebase: !!FB,
    cache: { entries: cache.size, mediaEntries: media.size, mediaMB: Math.round(mediaBytes / 1048576), inflight: inflight.size },
    endpoints: [
      'GET /api/nav/subjects',
      'GET /api/nav/teachers?subject=...',
      'GET /api/nav/chapters?subject=...&teacher=...',
      'GET /api/nav/lessons?chapter=...',
      'GET /api/lesson?id=...',
      'GET /api/resolve/:token',
      'POST /api/play',
      'GET /api/hls-proxy?url=...',
      'GET /api/download?lesson_id=...&part=1&quality=720&format=mp4|ts',
      'GET /player?lesson_id=...&part=1',
      'POST /api/pull?subject=...  (x-pull-secret)',
      'GET /api/pull/status?subject=...',
      'GET /api/stored?subject=...',
      'GET /api/stored/link?lesson_id=...&part=1'
    ]
  });
});

loadPulled();
http.createServer(app).listen(PORT, () => {
  console.log(`Drosak App API + HLS Proxy v${VERSION} running on port ${PORT} (ffmpeg: ${HAS_FFMPEG})`);
});
