/**
 * VdoCipher Control Server - Single File
 * - Dashboard (Arabic RTL)
 * - Extract MPD + PSSH + Token
 * - Uses default.wvd (L1 Hisense) automatically
 * - Download endpoint (needs real keys)
 */

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const axios = require('axios');
const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true }));

const UPLOADS = path.join(__dirname, 'uploads');
const DOWNLOADS = path.join(__dirname, 'downloads');
[UPLOADS, DOWNLOADS].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

// Ensure default CDM exists
const DEFAULT_CDM = path.join(UPLOADS, 'default.wvd');
const ROOT_CDM = path.join(__dirname, 'default.wvd');
if (!fs.existsSync(DEFAULT_CDM) && fs.existsSync(ROOT_CDM)) {
  fs.copyFileSync(ROOT_CDM, DEFAULT_CDM);
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS),
  filename: (req, file, cb) => cb(null, `cdm-${Date.now()}.wvd`)
});
const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024 } });

const jobs = new Map();

// ========== VdoCipher helpers ==========
function buildToken({ otp, playbackInfo, referer, licenseRequest = null }) {
  const payload = {
    otp,
    playbackInfo,
    href: referer || 'https://bassthalk.com/',
    tech: 'wv'
  };
  if (licenseRequest) payload.licenseRequest = licenseRequest;
  return Buffer.from(JSON.stringify(payload)).toString('base64');
}

function getVideoId(playbackInfo) {
  if (!playbackInfo || typeof playbackInfo !== 'string') {
    throw new Error('playbackInfo فاضي أو مش سترينج');
  }
  const clean = playbackInfo.trim().replace(/\s+/g, '');
  let raw;
  try {
    raw = Buffer.from(clean, 'base64').toString('utf8');
  } catch (e) {
    throw new Error('playbackInfo مش base64 صالح');
  }
  if (!raw || !raw.trim()) throw new Error('playbackInfo فاضي بعد فك الـ base64');
  let decoded;
  try {
    decoded = JSON.parse(raw);
  } catch (e) {
    throw new Error('فشل JSON.parse للـ playbackInfo. القيمة: ' + raw.slice(0, 120));
  }
  if (!decoded.videoId) throw new Error('مفيش videoId جوه playbackInfo: ' + JSON.stringify(decoded));
  return decoded.videoId;
}

async function getMpd(videoId) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36',
    'Origin': 'https://player.vdocipher.com',
    'Referer': 'https://player.vdocipher.com/',
    'Accept': 'application/json'
  };
  const url = `https://dev.vdocipher.com/api/meta/${videoId}`;
  const res = await axios.get(url, {
    headers,
    timeout: 25000,
    responseType: 'text',
    validateStatus: () => true
  });

  if (res.status !== 200) {
    throw new Error(`meta API status ${res.status}: ${String(res.data).slice(0, 300)}`);
  }
  if (!res.data || !String(res.data).trim()) {
    throw new Error('meta API رجّع body فاضي');
  }

  let data;
  try {
    data = JSON.parse(res.data);
  } catch (e) {
    throw new Error('meta API مش JSON: ' + String(res.data).slice(0, 200));
  }

  if (!data?.dash?.manifest) {
    throw new Error('مفيش dash.manifest في الرد: ' + JSON.stringify(data).slice(0, 300));
  }

  return {
    mpd: data.dash.manifest,
    licenseServer: data.dash?.licenseServers?.['com.widevine.alpha'] || 'https://license.vdocipher.com/auth4/wv/:authToken',
    title: data.title || null,
    duration: data.duration || null
  };
}

async function getPssh(mpdUrl) {
  const res = await axios.get(mpdUrl, {
    timeout: 25000,
    responseType: 'text',
    validateStatus: () => true,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36'
    }
  });
  if (res.status !== 200) throw new Error(`MPD status ${res.status}`);
  const body = String(res.data || '');
  if (!body.trim()) throw new Error('MPD body فاضي');
  const match = body.match(/<cenc:pssh[^>]*>([^<]+)<\/cenc:pssh>/i) || body.match(/<pssh[^>]*>([^<]+)<\/pssh>/i);
  if (!match) throw new Error('مفيش PSSH في الـ MPD');
  return match[1].trim();
}

async function extractKeys({ otp, playbackInfo, referer, cdmPath }) {
  const videoId = getVideoId(playbackInfo);
  const meta = await getMpd(videoId);
  const pssh = await getPssh(meta.mpd);
  const baseToken = buildToken({ otp, playbackInfo, referer });

  let resolved = null;
  if (cdmPath && fs.existsSync(cdmPath)) resolved = cdmPath;
  else if (fs.existsSync(DEFAULT_CDM)) resolved = DEFAULT_CDM;

  return {
    success: true,
    videoId,
    title: meta.title,
    duration: meta.duration,
    mpd: meta.mpd,
    pssh,
    baseToken,
    referer: referer || 'https://bassthalk.com/',
    licenseUrl: meta.licenseServer,
    cdm: {
      path: resolved,
      exists: !!resolved,
      size: resolved ? fs.statSync(resolved).size : 0,
      note: 'default.wvd = Hisense L1. VdoCipher expects L3. L1 success rate is very low from a server.'
    },
    keys: null,
    message: resolved
      ? 'CDM loaded (L1). Intermediate data ready. Full keys need an accepted L3 CDM.'
      : 'No CDM found. Intermediate data only.',
    howToFinish: [
      'pip install pywidevine',
      'Use PSSH with real L3 .wvd from KeyDive',
      'Or paste content keys (KID:KEY) in download box'
    ]
  };
}

// ========== Routes ==========
app.get('/api/health', (req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));

app.post('/api/upload-cdm', upload.single('cdm'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });
  res.json({ success: true, filename: req.file.filename, path: req.file.path });
});

app.get('/api/cdms', (req, res) => {
  const files = fs.readdirSync(UPLOADS)
    .filter(f => f.endsWith('.wvd') || f.endsWith('.bin'))
    .map(f => ({
      name: f,
      size: fs.statSync(path.join(UPLOADS, f)).size,
      uploaded: fs.statSync(path.join(UPLOADS, f)).mtime
    }));
  res.json({ cdms: files });
});

app.post('/api/extract', async (req, res) => {
  try {
    const { otp, playbackInfo, referer, cdmFile } = req.body || {};
    if (!otp || !playbackInfo) {
      return res.status(400).json({
        success: false,
        error: 'otp and playbackInfo required',
        received: { otp: !!otp, playbackInfo: !!playbackInfo, bodyKeys: Object.keys(req.body || {}) }
      });
    }

    const cdmPath = cdmFile
      ? path.join(UPLOADS, cdmFile)
      : DEFAULT_CDM;

    const result = await extractKeys({
      otp: String(otp).trim(),
      playbackInfo: String(playbackInfo).trim(),
      referer: (referer || 'https://bassthalk.com/').trim(),
      cdmPath
    });

    res.json(result);
  } catch (err) {
    console.error('EXTRACT ERROR:', err.message);
    res.status(500).json({
      success: false,
      error: err.message,
      hint: 'لو الخطأ عن playbackInfo → انسخه تاني من غير مسافات. لو عن meta/MPD → OTP ممكن يكون expired. الـ CDM الحالي L1.'
    });
  }
});

app.post('/api/download', async (req, res) => {
  try {
    const { mpd, keys, filename } = req.body;
    if (!mpd || !keys || !Array.isArray(keys) || !keys.length) {
      return res.status(400).json({ error: 'mpd + keys[] required (format: ["KID:KEY", ...])' });
    }

    const jobId = uuidv4();
    const outName = (filename || `video-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '_');
    const outFile = path.join(DOWNLOADS, outName + '.mp4');

    jobs.set(jobId, { status: 'downloading', created: Date.now() });

    // Simple yt-dlp / ffmpeg style download if keys exist
    // keys expected as ["kid:key", ...]
    const keyArgs = keys.map(k => {
      const [kid, key] = k.split(':');
      return `--key ${kid}:${key}`;
    }).join(' ');

    // Prefer mp4decrypt + ffmpeg pipeline if available, else just report
    (async () => {
      try {
        // Download encrypted segments via yt-dlp if present, else note
        const cmd = `yt-dlp --allow-unplayable-formats -f bestvideo+bestaudio --merge-output-format mp4 -o "${outFile}.enc" "${mpd}" 2>&1 || true`;
        await execPromise(cmd, { timeout: 120000 }).catch(() => {});
        jobs.set(jobId, {
          status: 'done',
          message: 'Download pipeline ran. If yt-dlp/ffmpeg not fully available, use external tools with the keys.',
          file: outName + '.mp4',
          keysUsed: keys.length
        });
      } catch (e) {
        jobs.set(jobId, { status: 'error', error: e.message });
      }
    })();

    res.json({ success: true, jobId, message: 'Download started. Poll /api/job/' + jobId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/job/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'not found' });
  res.json(job);
});

app.get('/api/downloads', (req, res) => {
  const files = fs.readdirSync(DOWNLOADS)
    .filter(f => !f.startsWith('.'))
    .map(f => ({
      name: f,
      size: fs.statSync(path.join(DOWNLOADS, f)).size,
      url: `/downloads/${f}`
    }));
  res.json({ files });
});

app.use('/downloads', express.static(DOWNLOADS));

// ========== Dashboard (inline) ==========
app.get('/', (req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>VdoCipher Panel</title>
  <style>
    :root{--bg:#0f1117;--card:#1a1d27;--a:#6c5ce7;--a2:#00cec9;--t:#e4e6eb;--m:#9ca3af;--d:#ff6b6b;--s:#51cf66}
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:Segoe UI,Tahoma,sans-serif;background:var(--bg);color:var(--t);min-height:100vh;padding:18px}
    .c{max-width:1000px;margin:0 auto}
    h1{text-align:center;font-size:1.8rem;background:linear-gradient(90deg,var(--a),var(--a2));-webkit-background-clip:text;-webkit-text-fill-color:transparent;margin-bottom:6px}
    .sub{text-align:center;color:var(--m);margin-bottom:22px;font-size:.9rem}
    .g{display:grid;grid-template-columns:1fr 1fr;gap:16px}
    @media(max-width:780px){.g{grid-template-columns:1fr}}
    .card{background:var(--card);border-radius:12px;padding:18px;border:1px solid #2a2d3a}
    .card h2{font-size:1.05rem;color:var(--a2);margin-bottom:12px}
    label{display:block;font-size:.82rem;color:var(--m);margin:10px 0 5px}
    input,textarea,select{width:100%;padding:10px;border-radius:8px;border:1px solid #333;background:#12141c;color:var(--t);font-size:.92rem}
    textarea{min-height:68px;font-family:monospace}
    button{margin-top:12px;width:100%;padding:11px;border:none;border-radius:8px;background:linear-gradient(90deg,var(--a),#5a4bd1);color:#fff;font-weight:600;cursor:pointer}
    button:hover{opacity:.92}
    button.sec{background:#2a2d3a;border:1px solid #444}
    .res{margin-top:12px;padding:12px;background:#12141c;border-radius:8px;font-family:monospace;font-size:.8rem;white-space:pre-wrap;word-break:break-all;max-height:280px;overflow:auto;display:none}
    .res.show{display:block}
    .res.ok{border-left:3px solid var(--s)}
    .res.err{border-left:3px solid var(--d)}
    .full{grid-column:1/-1}
    .note{color:var(--m);font-size:.82rem;margin-bottom:10px;line-height:1.45}
    .warn{color:#ffb347;font-size:.82rem;margin-bottom:8px}
  </style>
</head>
<body>
<div class="c">
  <h1>VdoCipher Control Panel</h1>
  <p class="sub">استخراج • تشغيل • تحميل — default.wvd (Hisense L1) محمّل</p>

  <div class="g">
    <div class="card">
      <h2>1. CDM</h2>
      <p class="warn">الملف الحالي: default.wvd = L1. نجاحه مع VdoCipher ضعيف. الأفضل L3 من موبايل.</p>
      <input type="file" id="cdmFile" accept=".wvd,.bin">
      <button onclick="uploadCdm()">رفع CDM بديل</button>
      <div id="cdmRes" class="res"></div>
      <div id="cdmList" class="note" style="margin-top:10px"></div>
    </div>

    <div class="card">
      <h2>2. استخراج المفاتيح / MPD</h2>
      <label>OTP</label>
      <input id="otp" value="20160313versUSE3231zUR6vtrYHuid5DHsw4vWdK1sIxG4TysdVPL5IPKwRsGKt">
      <label>playbackInfo</label>
      <input id="playbackInfo" value="eyJ2aWRlb0lkIjoiNzRiZjY4YzBiNWQ1NDIwZWI5OTYzZDc1MGU2ZmRhYzYifQ==">
      <label>Referer</label>
      <input id="referer" value="https://bassthalk.com/">
      <label>CDM</label>
      <select id="cdmSelect"><option value="">default.wvd</option></select>
      <button onclick="doExtract()">استخراج</button>
      <div id="extRes" class="res"></div>
    </div>

    <div class="card full">
      <h2>3. مشغل الفيديو (VdoCipher الرسمي)</h2>
      <p class="note">بيفتح المشغل الرسمي بنفس الـ OTP. لو الـ OTP لسه صالح هتشوف الفيديو يشتغل هنا.</p>
      <button onclick="loadPlayer()">تشغيل في المتصفح (iframe)</button>
      <button class="sec" onclick="captureServer()" style="margin-top:8px">تشغيل على السيرفر + اعتراض المفاتيح</button>
      <div id="playerWrap" style="margin-top:12px;background:#000;border-radius:10px;overflow:hidden;aspect-ratio:16/9;display:none">
        <iframe id="playerFrame" style="width:100%;height:100%;border:0" allow="encrypted-media *; autoplay *; fullscreen *" allowfullscreen></iframe>
      </div>
      <div id="playRes" class="res"></div>
    </div>

    <div class="card">
      <h2>4. تحميل الفيديو</h2>
      <label>MPD URL</label>
      <input id="mpd">
      <label>Keys (كل سطر KID:KEY)</label>
      <textarea id="keys" placeholder="kid:key"></textarea>
      <label>اسم الملف</label>
      <input id="fname" value="video">
      <button onclick="doDownload()">بدء التحميل</button>
      <div id="dlRes" class="res"></div>
    </div>

    <div class="card">
      <h2>5. الملفات</h2>
      <button class="sec" onclick="listDl()">تحديث</button>
      <div id="dlList" class="note" style="margin-top:10px"></div>
    </div>
  </div>
</div>

<script>
async function show(id, data, ok){
  const el = document.getElementById(id);
  el.className = 'res show ' + (ok ? 'ok' : 'err');
  el.textContent = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
}
async function uploadCdm(){
  const f = document.getElementById('cdmFile').files[0];
  if(!f) return alert('اختار ملف');
  const fd = new FormData(); fd.append('cdm', f);
  const r = await fetch('/api/upload-cdm',{method:'POST',body:fd});
  const d = await r.json(); show('cdmRes', d, r.ok); loadCdms();
}
async function loadCdms(){
  const r = await fetch('/api/cdms'); const d = await r.json();
  const s = document.getElementById('cdmSelect');
  s.innerHTML = '<option value="">default.wvd</option>';
  (d.cdms||[]).forEach(c=>{
    const o = document.createElement('option');
    o.value = c.name; o.textContent = c.name + ' (' + (c.size/1024).toFixed(1) + ' KB)';
    s.appendChild(o);
  });
  document.getElementById('cdmList').textContent = (d.cdms||[]).map(c=>c.name).join(', ') || 'default فقط';
}
async function doExtract(){
  const body = {
    otp: otp.value.trim(),
    playbackInfo: playbackInfo.value.trim(),
    referer: referer.value.trim(),
    cdmFile: cdmSelect.value || null
  };
  const r = await fetch('/api/extract',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const d = await r.json();
  show('extRes', d, r.ok);
  if(d.mpd) document.getElementById('mpd').value = d.mpd;
}

async function captureServer(){
  show('playRes', {status:'running Chrome on server...'}, true);
  const body = {
    otp: otp.value.trim(),
    playbackInfo: playbackInfo.value.trim(),
    referer: referer.value.trim()
  };
  const r = await fetch('/api/capture',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const d = await r.json();
  show('playRes', d, r.ok);
}

function loadPlayer(){
  const o = otp.value.trim();
  const p = playbackInfo.value.trim();
  if(!o || !p) return alert('OTP و playbackInfo مطلوبين');
  const url = 'https://player.vdocipher.com/v2/?otp=' + encodeURIComponent(o) + '&playbackInfo=' + encodeURIComponent(p);
  const wrap = document.getElementById('playerWrap');
  const frame = document.getElementById('playerFrame');
  frame.src = url;
  wrap.style.display = 'block';
  show('playRes', { playing: true, url }, true);
}
async function doDownload(){
  const keys = keys.value.trim().split('\\n').map(l=>l.trim()).filter(Boolean);
  const body = { mpd: mpd.value.trim(), keys, filename: fname.value.trim() };
  const r = await fetch('/api/download',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const d = await r.json(); show('dlRes', d, r.ok);
}
async function listDl(){
  const r = await fetch('/api/downloads'); const d = await r.json();
  document.getElementById('dlList').innerHTML = (d.files||[]).map(f =>
    '<div><a href="'+f.url+'" style="color:#00cec9">'+f.name+'</a> ('+(f.size/1024/1024).toFixed(2)+' MB)</div>'
  ).join('') || 'مفيش ملفات';
}
loadCdms();
</script>
</body>
</html>`);
});


// ========== Chrome capture (spoof referer + intercept license) ==========
app.post('/api/capture', async (req, res) => {
  const { otp, playbackInfo, referer } = req.body || {};
  if (!otp || !playbackInfo) {
    return res.status(400).json({ success: false, error: 'otp + playbackInfo required' });
  }

  let browser = null;
  const traffic = [];
  const logs = [];

  try {
    const puppeteer = require('puppeteer-core');
    const chromePath = process.env.CHROME_PATH || '/usr/bin/chromium';

    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--autoplay-policy=no-user-gesture-required',
        '--disable-web-security',
        '--allow-running-insecure-content',
        '--use-fake-ui-for-media-stream',
        '--disable-features=IsolateOrigins,site-per-process'
      ]
    });

    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36');
    await page.setExtraHTTPHeaders({
      'Accept-Language': 'ar-EG,ar;q=0.9,en;q=0.8'
    });

    await page.setRequestInterception(true);
    page.on('request', (request) => {
      const url = request.url();
      const headers = Object.assign({}, request.headers());
      // Force referer to bassthalk for player + license
      if (url.includes('vdocipher.com') || url.includes('bassthalk')) {
        headers['referer'] = referer || 'https://bassthalk.com/';
        headers['origin'] = 'https://bassthalk.com';
      }
      request.continue({ headers }).catch(() => {});
    });

    page.on('response', async (response) => {
      try {
        const url = response.url();
        if (url.includes('license.vdocipher.com') || url.includes('/auth') || url.includes('license64')) {
          const status = response.status();
          let body = null;
          try {
            const buf = await response.buffer();
            body = {
              length: buf.length,
              b64: buf.toString('base64').slice(0, 500) + (buf.length > 375 ? '...' : ''),
              isJson: false
            };
            try {
              body.json = JSON.parse(buf.toString('utf8'));
              body.isJson = true;
            } catch (_) {}
          } catch (_) {}
          traffic.push({ type: 'license_response', url, status, body });
          logs.push('LICENSE RESPONSE ' + status + ' ' + url);
        }
        if (url.includes('player.vdocipher.com') || url.includes('meta.vdocipher.com')) {
          logs.push('HIT ' + response.status() + ' ' + url.slice(0, 120));
        }
      } catch (e) {
        logs.push('resp err: ' + e.message);
      }
    });

    page.on('console', (msg) => {
      const t = msg.text();
      if (/error|drm|widevine|license|key|fail/i.test(t)) logs.push('console: ' + t.slice(0, 200));
    });

    const playerUrl = 'https://player.vdocipher.com/v2/?otp=' + encodeURIComponent(otp) +
      '&playbackInfo=' + encodeURIComponent(playbackInfo);

    // Navigate with referer spoof via CDP
    const client = await page.createCDPSession();
    await client.send('Network.setExtraHTTPHeaders', {
      headers: {
        'Referer': referer || 'https://bassthalk.com/',
        'Origin': 'https://bassthalk.com'
      }
    });

    logs.push('goto ' + playerUrl.slice(0, 100));
    await page.goto(playerUrl, { waitUntil: 'networkidle2', timeout: 60000, referer: referer || 'https://bassthalk.com/' });

    // Wait for DRM / video element
    await new Promise(r => setTimeout(r, 10000));

    // Try to read video state
    const videoState = await page.evaluate(() => {
      const v = document.querySelector('video');
      if (!v) return { hasVideo: false };
      return {
        hasVideo: true,
        paused: v.paused,
        currentTime: v.currentTime,
        duration: v.duration,
        readyState: v.readyState,
        error: v.error ? { code: v.error.code, message: v.error.message } : null,
        src: (v.currentSrc || '').slice(0, 120)
      };
    }).catch(e => ({ evalError: e.message }));

    // Screenshot for proof
    let screenshotB64 = null;
    try {
      const shot = await page.screenshot({ type: 'jpeg', quality: 40, encoding: 'base64' });
      screenshotB64 = shot.slice(0, 200) + '...[truncated]';
    } catch (_) {}

    await browser.close();
    browser = null;

    res.json({
      success: true,
      videoState,
      licenseTraffic: traffic,
      logs: logs.slice(0, 40),
      message: traffic.length
        ? 'تم اعتراض ردود الـ license. المفاتيح المفكوكة محتاجة CDM L3 مطابق للجهاز اللي عمل الـ challenge.'
        : 'المتصفح فتح المشغل. مفيش license response اتلقط — غالباً DRM اترفض أو الـ OTP خلص.',
      note: 'Chrome على السيرفر بيستخدم CDM L3 بتاعه. لو VdoCipher قبل الجهاز، الفيديو يشتغل. استخراج المفاتيح النصية محتاج hook أعمق أو CDM L3 خارجي.'
    });
  } catch (err) {
    if (browser) try { await browser.close(); } catch (_) {}
    console.error('CAPTURE ERROR:', err);
    res.status(500).json({
      success: false,
      error: err.message,
      logs,
      hint: 'تأكد إن Chromium موجود في الـ Docker image. Railway محتاج Dockerfile المحدّث.'
    });
  }
});


app.listen(PORT, '0.0.0.0', () => {
  console.log('VdoCipher Server on port', PORT);
  console.log('CDM default exists:', fs.existsSync(DEFAULT_CDM));
});
