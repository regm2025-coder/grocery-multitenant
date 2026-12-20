# نظام البيع والمخزون (فرع feature/sales-inventory)

## ما يفرضه Firestore نفسه (قواعد، لا واجهة)
- **الفاتورة** `sales/{id}`: بنود (≤ 6) + `total` + `n` + وقت الخادم + هوية الكاشير. لا تُعدَّل ولا تُحذف أبدًا.
- **الإجمالي**: القاعدة تحسب Σ(سعر×كمية) للبنود الستة وترفض أي إجمالي مختلف (هامش 0.005).
- **السعر والكمية**: خصم المخزون لا يُقبل إلا إذا طابقت كميته كمية البند، وطابق سعر البند **سعر الصنف الحالي** في الخادم، ولا ينزل المخزون تحت 0.
- **الذرّية**: الفاتورة + حركة مخزون لكل بند + الخصم في دفعة واحدة؛ فشل أي جزء = لا شيء يُكتب.
- **لا بند وهمي**: كل بند يجب أن يقابله خصم يشير لنفس الفاتورة والبند، وحركة مخزون. وعدم تكرار رقم الفاتورة يمنع الخصم المزدوج.
- **حركات المخزون** `stockMoves/{ref}_{pid}`: سبب (بيع/إرجاع/افتتاحي/توريد/تالف/تصحيح) + المستخدم + وقت الخادم + الفرق. للمدير فقط قراءةً، ولا تُعدَّل.
- **المرتجعات** `returns` + عدّاد `saleReturns`: للمدير فقط؛ لا يتجاوز المرتجع الكمية المباعة (تراكميًا)، والمبلغ = كمية × سعر البند، وتعود الكمية للمخزون بحركة مطابقة.
- **التدقيق** `audit`: أي تعديل سعر/كود/تكلفة/كمية يدوية/حذف صنف/إنشاء صنف يستلزم وثيقة تدقيق جديدة (للمدير، بهويته ووقت الخادم).
- **الكاشير** لا يقرأ: التكلفة، الأرباح، الحركات، التدقيق، المرتجعات، ولا فواتير غيره. ولا يصل لأي محل آخر.

## صلاحيات الموظفين والبيع الآجل (مفروضة في قواعد Firestore)
- وثيقة `perms/{uid}` لكل كاشير بثماني صلاحيات مستقلة: `cash` بيع نقدي، `credit` بيع آجل، `customersEdit` إضافة/تعديل العملاء، `customersView` عرض الحسابات والديون، `payments` تسجيل الدفعات، `profits` الأرباح والتكلفة، `reports` التقارير المالية، `closeAccount` إغلاق حساب عميل. المدير يملك الكل ضمنًا. تُنشأ مع الكاشير بأقل صلاحية (نقدي فقط).
- **تغييرها للمدير فقط**، صلاحية واحدة لكل طلب، مع وثيقة تدقيق `perm-change` (الكاشير، الصلاحية، القيمة القديمة والجديدة، المدير، وقت الخادم) تتحقق القاعدة من صدق القيمتين. الكاشير لا يعدّل صلاحياته ولا يقرأ إلا وثيقته.
- **الأثر فوري**: كل عملية تُقيَّم في الخادم بقراءة `perms` الحالية؛ والواجهة تستمع لوثيقة الكاشير فتتغيّر دون خروج. تغيير صلاحيات كاشير لا يمسّ غيره (اختبار مخصص).
- **البيع الآجل**: الفاتورة `pay:'credit'` + `cid` + خصم المخزون + قيد `ledger/c_<sale>` + زيادة `customerAccounts/<cid>.balance` في دفعة ذرّية واحدة. القاعدة تتحقق أن قيد الدفتر = إجمالي الفاتورة، وأن العميل مفعّل له الآجل وغير مغلق، وأن الزيادة = قيمة القيد. لا يمكن تحريك الرصيد دون قيد دفتر مطابق.
- **الدفعات**: `payments/<id>` + قيد `ledger/p_<id>` + خفض الرصيد، جزئية أو كاملة، لا تتجاوز الدين، **ولا تُعدَّل ولا تُحذف** (للجميع). الدفتر `ledger` ثابت أيضًا.
- **تعطيل الآجل**: لكل كاشير (`credit`) أو لكل عميل (`creditEnabled`، للمدير فقط). الكاشير لا ينشئ عميلًا بآجل مفعّل. إغلاق الحساب يتطلب `closeAccount` ورصيدًا صفرًا؛ إعادة الفتح للمدير فقط.
- **الاطلاع**: العملاء/الأرصدة/الدفتر تحتاج `customersView` (أو `reports` للدفتر)، والتكلفة والربح (`costHistory`, `saleCosts`) تحتاج `profits` فقط، وكل فواتير المحل تحتاج `reports`. رؤية الديون لا تكشف الربح والعكس.
- **قيود جديدة**: كاشير قديم بلا وثيقة `perms` يُمنع من كل شيء (إغلاق افتراضي) إلى أن يُنشأ له سجل؛ لا يوجد في الواجهة زر لإنشائه (يُنشأ مع حساب جديد). لا يوجد حد ائتماني للعميل، ولا عكس لدفعة خاطئة (الدفتر ثابت)، وتدقيق إنشاء/تعديل العملاء غير مفروض بالقواعد (الدفتر والدفعات ثابتة، أما اسم العميل فيُعدَّل بلا أثر مالي). الفاتورة الآجلة تتبع حد 6 بنود نفسه (اختُبرت 1..6).

## الانقطاع وعدم الخصم المزدوج (واجهة + قواعد)
رقم الفاتورة يُحفظ محليًا قبل الإرسال. عند فشل/انقطاع: لا يُرسل شيء جديد؛ تُعاد المحاولة **بنفس الرقم** بعد التحقق هل سُجّلت (حالة ضياع الرد). إن رُفضت نهائيًا (مخزون/سعر تغيّر) تعود البنود للسلة.

## نتائج Emulator الفعلية (GitHub Actions)
- حد Firestore: **1000 تعبير لكل طلب** (وليس فقط حد قراءات الوثائق). النسخة الأولى من قاعدة الفاتورة تجاوزته عند 4 بنود فأكثر؛ بعد تبسيطها نجحت فواتير 1..6 بنود وفشلت 7 (الاختبار `basket limit` يطبع تقريرًا بكل حجم).
- سجل التكلفة صار `costHistory` (إضافة فقط: لا تعديل ولا حذف ولا استبدال، ويبقى بعد حذف الصنف). تدقيق إنشاء الموظف وتعديله/تعطيله مفروض بالقواعد (`lastAudit` + وثيقة تدقيق جديدة).

## القيود المتبقية (معلنة)
1. حد الفاتورة **6 بنود** (السلة الأكبر تُقسَّم تلقائيًا). رفعه يستلزم خادمًا موثوقًا؛ البديل المجاني الآمن: دوال Postgres (Supabase). **تغيير معماري يحتاج موافقتك.**
2. تدقيق عمليات المدير العام (إنشاء مدير محل/إيقاف محل) غير مفروض بالقواعد.
3. اسم البند في الفاتورة (`n`) نص حر من الكاشير؛ الأسعار والكميات والإجمالي مُتحقَّق منها، لكن الاسم المعروض غير مقيّد بكونه اسم الصنف.
4. أرشفة/تنظيف المرتجعات والسجلات: لا يوجد (تنمو دون حد؛ الخطة المجانية تحدّ القراءات اليومية).
5. التسجيل المفتوح في Firebase Auth (مفتاح الواجهة عام): لا يمنح أي وصول بلا وثيقة عضوية، لكنه يتيح إنشاء حسابات وهمية.
6. اختبار انقطاع الاتصال الحقيقي (شبكة فعلية) لم يُجرَ؛ المنطق اختُبر بمحاكاة، والقواعد على Emulator.

## P1 — النسخ الاحتياطي، العمل دون إنترنت، وترقيم الصفحات

**النسخ الاحتياطي (تبويب «نسخ احتياطي» للمدير فقط)**
- تصدير JSON كامل لبيانات المحل (يشمل بصمة SHA-256 للتحقق، ولا يشمل بريد الدخول المشتق) وCSV لجداول: الأصناف، العملاء والأرصدة، الفواتير (سطر لكل بند)، الدفعات، المرتجعات، الورديات. خلايا CSV التي تبدأ بـ `= + - @` تُعطَّل لمنع حقن المعادلات في Excel. فلتر تاريخ اختياري للسجلات الزمنية.
- الاستعادة «إضافة فقط»: تتحقق من الصيغة والإصدار ورمز المحل (نسخة محل آخر مرفوضة) والبصمة (ملف معدَّل مرفوض) وصحة كل عنصر، ثم تعرض معاينة قبل الكتابة. تُضيف أصنافًا وعملاء غير موجودين فقط (بنفس المعرّف الأصلي، فلا تتكرر عند إعادتها)، ولا تكتب فوق أي بيانات حالية.
- حدّ مقصود: الأرصدة والديون والفواتير والورديات **لا تُستعاد** من الملف لأن قواعد الأمان (بلا خادم موثوق) تمنع إنشاء ديون أو فواتير بلا عمليتها الحقيقية؛ تبقى في الملف كأرشيف. العملاء المستعادون يبدؤون برصيد 0 والآجل معطّل.
- لا تغيير في قواعد Firestore: الاستعادة تستخدم نفس أشكال الكتابة المسموحة لإضافة صنف (تدقيق + تكلفة + حركة افتتاحية) وعميل (+حساب برصيد 0).

**العمل دون إنترنت**
- الفواتير والدفعات تُحفظ في طابور محلي قبل الإرسال بمعرّف ثابت؛ عند انقطاع الرد يُتحقق من الخادم قبل إعادة الإرسال (لا تكرار). الدفعة المرفوضة تنتقل لقائمة «دفعات مرفوضة» ظاهرة ولا تُحذف بصمت.
- نسخة محلية لكل مستخدم (الأصناف، العملاء، الصلاحيات، الوردية، الملف الشخصي) تُستعمل عند بدء التطبيق دون اتصال، مع شريط «غير متصل». القواعد تفرض الصلاحيات الحقيقية عند الإرسال.
- `sw.js` يخزّن مكتبات Firebase والخطوط بعد أول تحميل ليعمل التطبيق عند إعادة فتحه دون إنترنت (أول تحميل يحتاج اتصالًا).

**ترقيم الصفحات**
- فواتيري، سجل الورديات، كشف حساب العميل: 20 عنصرًا لكل صفحة (يُقرأ 21 فقط) مع «تحميل المزيد» وفلتر من/إلى. العملاء: بحث + 20 لكل صفحة، وأرصدة الصفحة المعروضة فقط؛ إجمالي الدين يُحسب عند الطلب.
- فهارس مركّبة مطلوبة: `shifts(uid,openedAt)` و`ledger(cid,t)` و`sales(uid,t)` (مذكورة في `firestore.indexes.json`). إن لم تكن منشورة يرجع التطبيق تلقائيًا لقراءة أوسع مع ترقيم محلي، فلا يتعطل شيء.

## P2 — Offline-first
- **فتح فوري:** `sw.js` (v4) يخزّن الواجهة ومكتبات Firebase والخطوط عند التثبيت ويقدّمها من الكاش فورًا (stale-while-revalidate، وإشعار عند وصول نسخة جديدة). لا يعترض إطلاقًا طلبات Firestore/Auth. التطبيق يدخل بالملف الشخصي المحفوظ ويتحقق من الخادم في الخلفية (إيقاف الحساب أو تغيّر الصلاحية يسري فور الاتصال).
- **تحميل محلي فوري:** الأصناف والعملاء والأرصدة المعروضة والصلاحيات والوردية والسلة تُقرأ من التخزين المحلي (لكل مستخدم) ثم تستبدلها بيانات الخادم. لا تكلفة ولا أرباح في النسخة المحلية.
- **حفظ فوري:** الفاتورة/الدفعة تُحفظ محليًا (ويفشل البيع صراحةً إن امتلأ التخزين، وتبقى السلة) ثم تُرسل في الخلفية؛ البيع التالي غير معطّل، والمخزون المعروض يخصم الكميات المنتظرة.
- **مزامنة ذكية:** تُجدول فقط عند وجود عمليات، تتوقف دون اتصال وفي الخلفية، وتتباعد (4ث، 8، 16 … حتى 5 دقائق مع عشوائية). معرّفات ثابتة + تحقق من الخادم قبل إعادة الإرسال = لا تكرار. شارة حالة في الأعلى ولوحة تفاصيل (معلّقة/مرفوضة/آخر مزامنة/المحاولة التالية/مزامنة الآن).
- **الخصوصية:** الخروج الصريح يمسح نسخ البيانات والملف الشخصي من الجهاز ويُبقي الطوابير غير المرسلة (مع تأكيد قبل الخروج).

## M1: accounting add-ons (branch `dev/muyasir-upgrade`)

All additive, manager-only, immutable records. **The rules change is NOT deployed** (CI deploys rules only from `feature/sales-inventory`); until a rules publish is approved the new tab will be refused by the live ruleset.

| Feature | Where | Rules (Emulator tests, section J) |
|---|---|---|
| Exchange-rate history (SAR, USD per YER) | محاسبة ← أسعار الصرف | `rates`: append-only, manager only |
| Expenses / deposits / withdrawals, any currency, rate snapshot, cancel by mirror `void` entry | محاسبة ← الصندوق | `cashMoves`: yer = amount x rate, `v_<id>` void once, no edit/delete |
| Suppliers: purchases, payments, statement (printable) | محاسبة ← الموردون | `suppliers`, `supplierAccounts`, `supplierLedger`: atomic balance + ledger, no overpay, no replay |
| Customer opening balance (once per customer) | العملاء ← رصيد افتتاحي | ledger type `opening`, id `o_<cid>` |
| Receipt print / share (no cost, no profit) | البيع ← آخر فاتورة، فواتيري | client only |
| Low-stock alert + stocktake (applies "correction" with audit + stock move) | المخزون | client only (existing rules) |
| Summary: customer debts, supplier debts, stock value | محاسبة ← ملخص | read only |

Not done (needs a decision, see the report): multi-unit products, avg-cost, card/transfer/discount/free-item/partial payment on an invoice, invoice cancel/edit history. Purchases do not change stock by themselves (use the inventory restock), so a purchase and its stock-in are two steps.

## M2: multi-unit products

- A product keeps `qty` in **base pieces** (int). Optional `unit` (base unit name, default «حبة») and `units` (up to 3 packs, UI offers 2): `{name, f, code?}` where `f` = base pieces in the pack (int 2..100000) and `code` = the pack's own barcode.
- Selling a pack = selling `f` base pieces at the base price, so the sale / stock / shift rules did not change (a pack price different from f x piece price is **not** supported: the rules force line price = product price).
- Cashier: `+ كرتون (12)` buttons in the cart line, scanning a pack barcode adds `f` pieces, stock shown as «2 كرتون و6 حبة».
- Manager: «الوحدات» (set units, audited as product-edit/field units), «توريد بوحدة» (restock in packs: audit + stock move in pieces).
- Rules: `validUnits` in `validProduct` (manager create/edit only, so the sale path pays no extra rule cost). Emulator section K; pure helpers tested in `tests/units.test.cjs`.
- Backup export carries units; restore keeps valid units.

## M3: weighted-average cost

Every restock of an existing product (add-product form, or «توريد بوحدة» with an optional unit cost) computes `avg = (oldQty*oldCost + inQty*inCost) / (oldQty+inQty)` (4 decimals; no previous stock or unknown cost -> incoming cost; quantity 0 = explicit cost correction) and appends a normal, immutable `costHistory` entry. Profit reports already use the cost in force at the sale time, so they now follow the moving average with **no rules change**. The audit entry stores `prevCost`, `qtyBefore`, `cost` (incoming) and `avgCost`. Stock corrections, returns and stocktake never change the average. Sales made before this change keep the cost that was in force then.

## M4: payment methods, discounts, partial payment, invoice cancel

- **Methods**: cash | card | transfer | credit. Card/transfer need the new `noncash` permission and a reference number (`payRef`, ≤40); they never touch the drawer (`cashSales` unchanged) and carry no customer.
- **Discount** (`discount` permission): a fixed amount (or % converted to an amount on the device) stored as `disc` on the sale. Rules verify `total = sum(lines) - disc`, `disc > 0`, `total > 0`. The discount is split across the invoices of a split cart in proportion, remainder on the last.
- **Reports**: line revenue is scaled by `total / (total + disc)`, so profit is on what was really charged. New line «حسب طريقة الدفع» with totals per method and total discounts; the sales CSV has discount + reference columns.
- **Returns**: a discounted invoice refunds each line pro rata (`q x p x total/(total+disc)`, enforced by the rules, tolerance 0.01). Card/transfer invoices are refunded outside the drawer.
- **Partial payment**: a credit sale for the full (discounted) total plus a separate cash payment linked to it (`after`). The payment is sent only after its invoice is recorded and is dropped if the invoice is refused, so a payment can never settle other debt by mistake.
- **Cancel invoice** (manager): returns every remaining line, one return + audit entry per line with the reason «إلغاء فاتورة: …». Nothing is deleted; an interrupted cancel can be repeated and finishes the rest.
- **Rules budget**: a six-line sale is close to Firestore's 1000-expression limit per request. The permission check on this path is the cheap `canM(member, …)`. Emulator tests pin the worst cases: six lines cash/credit/cash+discount/card(+discount) pass; **credit + discount is limited to four lines** (five passed in CI, six did not), so the client splits larger credit+discount invoices.
- Tests: Emulator section L (rules), `tests/ui/pay-smoke.cjs` (device, fake Firebase, no rules).
