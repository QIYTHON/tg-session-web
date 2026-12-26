# 🔐 مستخرج جلسات Telethon على GitHub Pages

صفحة ويب خفيفة تعمل **100% داخل متصفح الموبايل** باستخدام بيانات الهاتف الحقيقية (بدون سيرفر وسيط)، وتتصل مباشرةً بـ Telegram عبر WebSocket (`GramJS`) ثم تحوّل الجلسة تلقائياً إلى صيغة **Telethon `StringSession` v1** الجاهزة للصق في البوت.

## خطوات النشر على GitHub Pages (دقيقة واحدة)

1. أنشئ مستودعاً (Repository) جديداً على GitHub (مثلاً باسم `tg-session-web` — عام أو خاص حسب خطتك).
2. ارفع جميع ملفات هذا المجلد (بما فيها مجلد `.github/workflows/deploy.yml`).
3. ادخل في المستودع إلى: **Settings ← Pages ← Build and deployment ← Source** واختر **GitHub Actions**.
4. من تبويب **Actions** تأكد من نجاح مهمة `Build & Deploy to GitHub Pages` (تستغرق ~40 ثانية)، وسيظهر لك رابط الصفحة المباشر `https://<username>.github.io/tg-session-web/`.

## ميزة الرابط المختصر لصاحبك (اختياري)

يمكنك إرسال الرابط لصاحبك مضافاً له `API_ID` و`API_HASH` بعد علامة `#` (جزء الـ `#` لا يُرسل أبداً لأي سيرفر وتُحفظ القيم محلياً على متصفحه ويُخفى الرابط تلقائياً):

```
https://<username>.github.io/tg-session-web/#api_id=123456&api_hash=YOUR_API_HASH
```
