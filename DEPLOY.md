# من الملفات المحلية إلى رابط عام: GitHub ← Vercel ← عميل clayd

## 1) جهّز المستودع محلياً

افتح PowerShell في المجلد الأساسي:

```powershell
cd C:\Users\iyad0\Clayd\cloud-tunnel
git init
git add .
git commit -m "clayd tunnel + vercel relay"
```

> `.env` و `.dev.vars` و `.vercel/` و `node_modules/` مستبعدة بالفعل في `.gitignore`.

## 2) أنشئ مستودع GitHub وادفع الملفات

### الطريقة A — GitHub CLI (الأسهل)

```powershell
gh auth login
gh repo create clayd --private --source=. --remote=origin --push
```

### الطريقة B — من المتصفح

1. افتح https://github.com/new وأنشئ مستودعاً باسم `clayd` (خاص أو عام).
2. لا تضف README أو .gitignore (الملفات موجودة بالفعل).
3. ثم في PowerShell:

```powershell
git remote add origin https://github.com/<USERNAME>/clayd.git
git branch -M main
git push -u origin main
```

## 3) استيراد المشروع إلى Vercel

1. افتح https://vercel.com/login وسجّل الدخول بحساب GitHub.
2. **Add New… → Project** واختر مستودع `clayd`.
3. في شاشة Configure اضبط:
   - **Root Directory**: `vercel` ← مهم جداً، ملفات الـ relay داخل هذا المجلد.
   - **Framework Preset**: `Other`.
   - **Build Command**: اتركه فارغاً.
   - **Output Directory**: اتركه فارغاً.
   - **Install Command**: `npm install`.
4. أضف Environment Variable:
   - `Name`: `AUTH_TOKEN`
   - `Value`: كلمة سر قوية تختارها (مثلاً ناتج `openssl rand -hex 32`)
   - فعّلها لكل البيئات أو Production على الأقل.
5. اضغط **Deploy** وانتظر. انسخ رابط الإنتاج مثل:
   `https://clayd-abc123.vercel.app`

> تأكد أن **Fluid Compute** مفعّل (افتراضي للمشاريع الجديدة بعد 23 أبريل 2025).

## 4) شغّل الخدمة المحلية والعميل

في نافذة أولى:

```powershell
cd C:\Users\iyad0\Clayd\cloud-tunnel
node demo/server.js
```

في نافذة ثانية:

```powershell
cd C:\Users\iyad0\Clayd\cloud-tunnel
npm install
npm run client -- `
  --server wss://clayd-abc123.vercel.app/api/tunnel/control `
  --token "<AUTH_TOKEN>" `
  --subdomain clayd `
  --target http://127.0.0.1:3000
```

الرابط العام:

```
https://clayd-abc123.vercel.app/api/tunnel/clayd/hi
```

يجب أن يعيد `ok-200`.

## 5) التحديث لاحقاً

أي تعديل ترفعه إلى GitHub ينشر تلقائياً على Vercel:

```powershell
git add .
git commit -m "update relay"
git push
```

## استكشاف الأخطاء

| المشكلة | الحل |
| --- | --- |
| Build فشل | Root Directory يجب أن يكون `vercel` |
| `401` عند الاتصال | متغير `AUTH_TOKEN` غير موجود أو مختلف |
| `502 tunnel-offline` | العميل غير مشغّل، أو الطلب وصل instance آخر |
| `404` | تأكد من المسار `/api/tunnel/<الاسم>/...` |
| انقطاع كل 5 دقائق | طبيعي على الخطة المجانية؛ العميل يعيد الاتصال تلقائياً |
