# Zaka Flood Server

سيرفر HTTP stress / flood بواجهة تحكم عربية (API + Dashboard) جاهز للنشر على Railway.
مبني على Node.js من غير أي مكتبات خارجية.

## الملفات

- `server.js` — السيرفر ومحرك الهجوم (GET / POST / مختلط / Slowloris / HTTP2 Rapid Reset + بروكسيات)
- `public/index.html` — لوحة التحكم
- `Dockerfile` + `railway.json` + `package.json` — إعداد النشر

## النشر على Railway (طريقة GitHub)

1. ارفع مجلد المشروع كامل على ريبو GitHub جديد.
2. ادخل Railway → **New Project** → **Deploy from GitHub repo** → اختار الريبو.
3. Railway هيكتشف `Dockerfile` ويبني تلقائياً (بدون أي أوامر إضافية).
4. من الريبو → **Settings → Networking → Generate Domain** → هيطلعلك رابط عام زي `https://xxxx.up.railway.app`.
5. افتح الرابط → لوحة التحكم.

## النشر على Railway (طريقة CLI)

```bash
npm i -g @railway/cli
railway login
railway init
railway up
railway domain
```

## متغيرات البيئة (Settings → Variables)

| المتغير | الافتراضي | الوظيفة |
|---|---|---|
| `PORT` | 8080 | Railway بيحدده تلقائياً |
| `AUTH_KEY` | فاضي | لو حطيته، لازم تدخله في اللوحة أو ترسله في هيدر `x-key` |
| `MAX_THREADS` | 300 | أقصى عدد خيوط |
| `MAX_CONNS` | 64 | أقصى اتصالات لكل خيط |
| `MAX_DURATION` | 3600 | أقصى مدة بالثواني |

## API

- `GET /api/status` — حالة الهجوم الحالي + آخر 20 هجوم
- `POST /api/start` — JSON: `{"url":"https://example.com","mode":"get","threads":40,"conns":20,"duration":60,"proxies":"ip:port\nip:port"}`
- `POST /api/stop` — إيقاف فوري

أنماط الهجوم (`mode`): `get` | `post` | `mix` | `slow` | `h2`

## ملاحظات

- القوة الفعلية = `threads × conns` (كل خيط بيفتح `conns` اتصال متزامن).
- كل طلب بياخد بروكسي عشوائي من اللستة (HTTP و HTTPS المدعومة بـ CONNECT).
- `slow` و `h2` بيشتغلوا مباشرة على الهدف (بدون بروكسيات).
- ابدأ بأرقام معقولة (مثلاً 20×10) وبعدين زوّد بالتدريج.
- هدفك التجريبي/اللي مالكش فيه: لو الموقع وراه Cloudflare/WAF قوي، الـ flood المباشر ممكن يترد بسرعة.
