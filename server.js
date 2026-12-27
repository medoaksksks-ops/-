/*
 * Drosak App API + HLS Proxy
 * الإصدار v2.0.0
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

const VERSION = '2.0.0';
const app = express();
const PORT = process.env.PORT || 3000;

const BASE_ORIGIN = process.env.UPSTREAM_ORIGIN || 'https://drosak-app.pages.dev';
const EMBED_REFERER = process.env.EMBED_REFERER || 'https://vidmoly.biz/';
// مهم: الأفضل تحط الكوكي في متغير DROSAK_COOKIE على Railway وتشيل القيمة الافتراضية دي من الكود.
const DEFAULT_COOKIE =
  'dd=9f09b494925579a295ced39436fcd73bceea; ds=eyJzIjoiMDdhN2VkNzc4OTIyZDZhNWRmMjEyOWNmOTE3YSIsImQiOiI5ZjA5YjQ5NDkyNTU3OWEyOTVjZWQzOTQzNmZjZDczYmNlZWEiLCJrIjowLCJpIjoxNzk4MzMwMTM0NTMzLCJlIjoxNzk4MzczMzM0NTMzLCJuIjoiYjQ2ZDQ5NGI5YTVjIn0.CAjM5iRovRaUcFAKNHvLyofWX8Uw6RS3C-Wq5OZJvXQ';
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

async function cachedGet(cacheKey, pathWithQuery, forceRefresh = false, ttl = TTL_MS) {
  const now = Date.now();
  const hit = cache.get(cacheKey);
  if (!forceRefresh && hit && hit.expiresAt > now) return hit.data;
  try {
    return await once('get:' + cacheKey, async () => {
      const data = await drosakFetch(pathWithQuery, { method: 'GET' });
      cache.set(cacheKey, { expiresAt: Date.now() + ttl, data });
      return data;
    });
  } catch (e) {
    if (hit && hit.expiresAt + STALE_MS > now) return hit.data; // المصدر واقع: نرجّع القديم
    throw e;
  }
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
    const playData = await drosakFetch('/api/play', { method: 'POST', body: JSON.stringify({ lesson_id, part }) });
    let resolvedUrl = playData?.url || '';
    if (!resolvedUrl && playData?.token) {
      const resolved = await cachedGet(`resolve:${playData.token}`, `/api/resolve/${encodeURIComponent(playData.token)}`, refresh, PLAY_TTL_MS);
      resolvedUrl = resolved?.url || '';
    }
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

// ---------- مسارات التصفح ----------
const wrap = (fn) => async (req, res) => { try { await fn(req, res); } catch (err) { if (!res.headersSent) res.status(err.status && err.status < 600 ? 502 : 502).json({ ok: false, error: err.message }); else res.end(); } };

app.get('/api/nav/subjects', wrap(async (req, res) => {
  const raw = await cachedGet('subjects', '/api/nav/subjects', req.query.refresh === '1');
  const subjects = Array.isArray(raw?.subjects) ? raw.subjects.map((s) => ({ ...s, imageUrl: resolveUrl(s.image) })) : [];
  res.json({ ...raw, subjects });
}));

app.get('/api/nav/teachers', wrap(async (req, res) => {
  const subject = String(req.query.subject || '').trim();
  if (!subject) return res.status(400).json({ ok: false, error: 'subject مطلوب' });
  const raw = await cachedGet(`teachers:${subject}`, `/api/nav/teachers?subject=${encodeURIComponent(subject)}`, req.query.refresh === '1');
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
    req.query.refresh === '1'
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
  const raw = await cachedGet(`lessons:${chapter}`, `/api/nav/lessons?chapter=${encodeURIComponent(chapter)}`, req.query.refresh === '1');
  const lessons = Array.isArray(raw?.lessons)
    ? raw.lessons.map((l) => ({ ...l, chapterImageUrl: resolveUrl(l.ci), subjectImageUrl: resolveUrl(l.si) }))
    : [];
  res.json({ ...raw, lessons });
}));

app.get('/api/lesson', wrap(async (req, res) => {
  const id = String(req.query.id || '').trim();
  if (!id) return res.status(400).json({ ok: false, error: 'id مطلوب' });
  res.json(await cachedGet(`lesson:${id}`, `/api/lesson?id=${encodeURIComponent(id)}`, req.query.refresh === '1'));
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

    const wantMp4 = String(req.query.format || (HAS_FFMPEG ? 'mp4' : 'ts')).toLowerCase() === 'mp4' && HAS_FFMPEG;
    const name = String(req.query.name || `lesson-${lesson_id}-p${part}`).replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 90) || 'lecture';
    const ext = wantMp4 ? 'mp4' : 'ts';
    res.setHeader('Content-Type', wantMp4 ? 'video/mp4' : 'video/mp2t');
    res.setHeader('Content-Disposition', `attachment; filename="lecture.${ext}"; filename*=UTF-8''${encodeURIComponent(name)}.${ext}`);
    res.setHeader('Cache-Control', 'no-store');

    let sink = res, ff = null;
    if (wantMp4) {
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
    if (wantMp4) ff.stdin.end(); else res.end();
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ ok: false, error: err.message });
    else res.end();
  }
});

app.get('/', (req, res) => {
  res.json({
    ok: true,
    version: VERSION,
    upstream: BASE_ORIGIN,
    ffmpeg: HAS_FFMPEG,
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
      'GET /api/download?lesson_id=...&part=1&quality=720&format=mp4|ts'
    ]
  });
});

http.createServer(app).listen(PORT, () => {
  console.log(`Drosak App API + HLS Proxy v${VERSION} running on port ${PORT} (ffmpeg: ${HAS_FFMPEG})`);
});
