# كاشير البقالة — نسخة المحلات المتعددة

تطبيق واحد مجاني لعدة محلات. الدخول: **رمز المحل + اسم المستخدم + كلمة المرور**.
المدير العام وحده ينشئ المحلات؛ لكل محل مدير وكاشيرون؛ الكاشير لا يرى التكلفة ولا الأرباح (مفروض بقواعد Firestore وبتصميم البيانات)؛ كل محل معزول بالمسار `shops/{shopId}/...`.

| الملف | الغرض |
|---|---|
| `index.html`, `sw.js`, `manifest.json`, الأيقونات | التطبيق (نفس واجهة التطبيق الحالي، متكيّف مع الأدوار) |
| `firestore.rules`, `firestore.indexes.json`, `firebase.json` | القواعد (غير منشورة) |
| `migration/transform.js`, `migration/migrate.html` | ترحيل بيانات المحل الحالي: قراءة فقط من القديم، نسخ للجديد |
| `tests/` | اختبارات: `rules.test.js` (Emulator)، `transform.test.cjs` و`migrate-guard.test.cjs` (Node فقط)، `ui/ui-smoke.cjs` (متصفح + Firebase وهمي) |
| `docs/DESIGN.md` | وثيقة التصميم المعتمدة |
| `docs/RUNBOOK.md` | خطوات التشغيل الفعلي (يدوية، تحتاج حسابك) |

## تشغيل الاختبارات
```
npm install
npm run test:unit    # بلا Emulator
npm run test:ui      # Chromium + Firebase وهمي (لا يختبر القواعد)
npm test             # الوحدة + قواعد Firestore على Emulator (يتطلب Java 21)
```
كل شيء محلي؛ لا يتصل بأي مشروع Firebase حقيقي.
