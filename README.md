# clayd

أداة تنفق عكسي: تعرض موقعك/API المحلي على رابط `https` عام باسم تختاره أنت.

```
موقعك المحلي  ←  عميل Node  ←  Python CLI (clayd)  ←  Vercel (relay)  ←  الرابط العام
```

- **العميل** (`client/index.js`) — Node.js، يفتح WebSocket نحو Vercel ويمرّر الطلبات.
- **الأداة** (`clayd.py`) — بايثون: إعداد، تشغيل، dashboard، مفاتيح API.
- **الخادم** (`vercel/api/tunnel/[...path].js`) — Vercel Function مجاني مع Fluid Compute.

## 1) الإعداد مرة واحدة

```powershell
cd C:\Users\iyad0\Clayd\cloud-tunnel
python clayd.py setup
```

الإعداد يسألك:
1. طريقة الدخول: **افتح المتصفح** (تسجيل بـ Google أو حساب Vercel جديد + نسخ API token) أو إدخال التوكن يدوياً.
2. رابط مشروع Vercel (الافتراضي `https://clayd-rust.vercel.app`).
3. اسم المشروع وكلمة سر النفق (`AUTH_TOKEN`) — يمكن توليدها تلقائياً، وتُرسل إلى Vercel عبر API إن أردت.
4. كلمة سر لوحة التحكم.

يُحفظ كل شيء في `C:\Users\iyad0\.clayd\config.json`.

> `clayd.bat` متوفر أيضاً: اكتب `clayd` بدل `python clayd.py` من نفس المجلد.

## 2) شغّل موقع الاختبار

```powershell
python test.py
```

افتح `http://localhost:8080`، اضغط الزر: يظهر في اللوغ:

```
press ..... [12:40:41] from 127.0.0.1
والصفحة تعرض مدة الاستجابة (مثال 0.76 s عبر النفق).
```

## 3) انشر الرابط العام

```powershell
python clayd.py -i localhost:8080 -o -n clayd
```

- `-i` العنوان المحلي (يقبل `localhost:8080`, `127.0.0.1:8080`, أو `http://...`).
- `-o` يعني «اعرضه عاماً».
- `-n` الاسم الذي تختاره. إن حذفته تسألك الأداة في التيرمينال.

النتيجة:

```
[+] Vercel يعمل — الأنفاق المتصلة حالياً: 0
...
[+] الرابط العام: https://clayd-rust.vercel.app/api/tunnel/clayd/
```

جرّب: `https://clayd-rust.vercel.app/api/tunnel/clayd/press` → يعيد `press ..... ok-200`.

> ملاحظة: روابط Vercel المفتوحة من نفس المتصفح تعمل مباشرة. إذا كانت صفحتك تستخدم مسارات مطلقة مثل `/style.css`، اجعلها relative (`style.css`) لأن الرابط العام له بادئة `/api/tunnel/<name>/`.

## 4) لوحة التحكم

```powershell
python clayd.py dashboard
```

تفتح صفحة دخول جميلة على `http://127.0.0.1:7777/login` (كلمة السر من `setup`). بعد الدخول:

- **قائمة النطاقات الشغّالة** مع الحالة ومدة الاستجابة وزر **إيقاف**.
- **قائمة مفاتيح API** مع **إنشاء** و**حذف**.
- زر «الدخول بـ Google / Vercel» يفتح صفحة Vercel لتسجيل الدخول أو إنشاء حساب.

أوامر سريعة:

```powershell
python clayd.py status              # فحص الخادم وكل الأنفاق
python clayd.py keys list
python clayd.py keys create myapp
python clayd.py keys delete 0
```

## نشر الخادم بنفسك (إن أردت مشروعاً جديداً)

1. ادفع الكود إلى GitHub (المستودع الحالي: `iyad02227-boop/clayd`).
2. في Vercel: **Import** المستودع، واضبط:
   - **Root Directory**: `vercel` (مهم جداً)
   - **Framework Preset**: `Other`
   - **Environment Variable**: `AUTH_TOKEN` = كلمة سر النفق
3. انشر. الصفحة الرئيسية są على شكل login/setup جميل، والفحص على `/api/tunnel/health`.

## حدود الخطة المجانية

- WebSocket يُغلق بعد ~300 ثانية؛ العميل يعيد الاتصال تلقائياً.
- الحالة في ذاكرة الـ Function؛ إن خدم instance آخر الطلب قد يظهر `502` لحظياً.
- حجم الطلب حتى 2MB، مهلة 60 ثانية، الذاكرة محسوبة من حصة Hobby.
- لا WebSocket upgrade ولا streaming؛ الطلبات myelin buffered.

## بديل مجاني آخر

نسخة Cloudflare Workers + Durable Objects موجودة في `worker/index.js` و`wrangler.toml`، أثبتت في اختبار محلي، وتعمل 24/7 بدون انقطاع الـ 5 دقائق — لكن تحتاج نشراً بحساب Cloudflare.

## ملفات مهمة

| الملف | الوصف |
| --- | --- |
| `clayd.py` / `clayd.bat` | أداة الأوامر بالبايثون |
| `test.py` | موقع الاختبار على المنفذ 8080 |
| `client/index.js` | محرك العميل Node |
| `vercel/api/tunnel/[...path].js` | الـ relay على Vercel |
| `vercel/index.html` | صفحة الدخول/الإعداد على Vercel |
| `DEPLOY.md` | دليل GitHub ← Vercel |
