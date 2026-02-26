CashBoxes Pro (PWA) - GitHub + Firebase

✅ Mobile First 100%
✅ Dark/Light Auto + Toggle
✅ Admin + Viewer
✅ صناديق + رصيد افتتاحي + رصيد مخزن ومتحدث تلقائيًا
✅ كشف حساب (من/إلى) + رصيد افتتاحي للفترة + رصيد جاري
✅ سندات تلقائية لكل صندوق (RC/PY) لكل سنة
✅ إلغاء السند (Void) - لا يظهر في الكشف أو Excel
✅ Excel (Admin فقط): استيراد/تصدير العمليات + تصدير أرصدة الصناديق
✅ شيكات مع صورة + الأيام المتبقية + إشعارات محلية عند الاستحقاق أثناء فتح التطبيق

رفع على GitHub Pages:
1) ارفع الملفات كما هي في جذر الريبو.
2) Settings > Pages > Deploy from branch (main / root).
3) افتح الرابط ثم من Chrome على الموبايل: Add to Home Screen للتثبيت.

Firebase:
- ضع المستخدم الأدمن (Acc@cash.local) في Firebase Auth مع كلمة مرور.
- قواعد Firestore/Storage موجودة في الملفات rules.

ملاحظة:
- إشعارات Push الحقيقية تحتاج Worker/Function. الحالي إشعار محلي أثناء فتح التطبيق.
