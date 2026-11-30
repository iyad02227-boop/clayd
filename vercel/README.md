# clayd relay على Vercel

هذا هو طرف الـ relay الذي يستقبل اتصال عميل `clayd` ويمنحه رابطاً عاماً على `vercel.app`.

## النشر

```bash
cd cloud-tunnel/vercel
npm install
npx vercel login
npx vercel env add AUTH_TOKEN     # ضع كلمة سر قوية (Production)
npx vercel --prod
```

سيظهر في النتيجة رابط المشروع مثل:

```
https://clayd-relay-xxx.vercel.app
```

> تأكد أن **Fluid Compute** مفعّل في المشروع (مفعّل افتراضياً للمشاريع الجديدة بعد 23 أبريل 2025).

## تشغيل العميل

من مجلد `cloud-tunnel` الأساسي:

```bash
npm run client -- \
  --server wss://clayd-relay-xxx.vercel.app/api/tunnel/control \
  --token "<AUTH_TOKEN>" \
  --subdomain clayd \
  --target http://127.0.0.1:3000
```

الرابط العام:

```
https://clayd-relay-xxx.vercel.app/api/tunnel/clayd/hi
```

الاسم `clayd` تختاره أنت عبر `--subdomain`. شغّل عملاء آخرين بأسماء مختلفة للحصول على روابط مستقلة.

### الأسهل: أداة clayd بالبايثون

من المجلد الأساسي `cloud-tunnel`:

```powershell
python clayd.py setup
python test.py
python clayd.py -i localhost:8080 -o -n clayd
python clayd.py dashboard
```

`setup` يسأل عن حسابك وتوكين Vercel ويحفظ الإعداد، و`dashboard` يفتح صفحة دخول جميلة لعرض الأنفاق وإيقافها وإدارة مفاتيح API. الصفحة الرئيسية على Vercel (`index.html`) شرح دخول Google/creation حساب.

> المسارات متعددة القطع (`/api/tunnel/<name>/...`) تعمل عبر rewrites في `vercel.json` لأن Vercel في المشاريع غير Next.js يدعم مقطعاً ديناميكياً واحداً فقط.

## حدود مهمة على Vercel

- اتصال WebSocket يُغلق بعد **300 ثانية** (حد الخطة المجانية)؛ العميل يعيد الاتصال تلقائياً، وقد تفشل الطلبات في ثواني الانقطاع.
- الحالة محفوظة في ذاكرة الـ Function؛ إن اختلف الـ instance الذي يستقبل الطلب العام عن الذي يحمل الاتصال، يظهر `502 tunnel-offline`. يعمل بشكل موثوق مع نفق واحد وحركة قليلة.
- حد حجم الطلب 2MB، ومهلة الطلب 60 ثانية.
- إبقاء اتصال مفتوح يستهلك من حصة الذاكرة المجانية (`360 GB-hrs/شهر`)؛ راقب لوحة Vercel.

لحل مشكلة الـ instances يمكن لاحقاً إضافة Upstash Redis لتوجيه الطلبات عبر pub/sub.
