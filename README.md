# 🍴 Restoran menyusi + Telegram buyurtma

Mijoz saytdan taom tanlaydi → buyurtma Telegram botga (ofitsiant/oshxona chatiga) keladi. Admin panel orqali menyu va buyurtmalar boshqariladi.

## Ishga tushirish

1. `npm install`
2. `.env` fayl yarating (`.env.example` dan nusxa oling):
   ```
   BOT_TOKEN=...        # @BotFather dan
   CHAT_ID=...          # buyurtma boradigan chat (bir nechta bo'lsa vergul bilan: 123,-100456)
   ADMIN_PASSWORD=...   # zaxira parol (ixtiyoriy, pastga qarang)
   ```
   Bot buyurtma yuboradigan chatda avval botga `/start` yozilgan (yoki bot guruhga qo'shilgan) bo'lishi kerak.
3. `npm start` → http://localhost:3001 (admin: `/admin`)

Ishga tushganda konsolda "✅ Bot muvaffaqiyatli ulandi" va "✅ Chat topildi" chiqishi kerak. Tekshirish: admin panelga kirib `POST /api/admin/telegram-test` chaqiring — botga test xabar keladi.

## Admin panel paroli
- Boshlang'ich parol `data/settings.json` da xesh ko'rinishida turadi (ochiq matn emas).
- Panelda: **Sozlamalar → Admin paroli** — parolni o'zgartirish (joriy parolni kiritish kerak; o'zgarganda eski sessiyalar bekor bo'ladi).
- Parol xeshlangani uchun uni keyin *ko'rib bo'lmaydi*; 👁️ tugmasi faqat yozayotgan matningizni ko'rsatadi.
- "Saqlangan parolni o'chirish" — panelda o'rnatilgan parolni olib tashlab, `.env` dagi `ADMIN_PASSWORD` ga qaytadi. Parolsiz kirish mumkin emas.
- Vercel'da parol/menyu o'zgarishi saqlanishi uchun KV (Redis) ulangan bo'lishi kerak.

## Menyuni boshqarish
Admin panelda qo'shilgan, o'zgartirilgan yoki o'chirilgan kategoriya va taomlar saytda 1 daqiqa ichida (yoki sahifa qayta ochilganda) avtomatik yangilanadi. Bo'sh kategoriya saytda ko'rinmaydi. O'chirilgan taom mijozning savatidan ham olib tashlanadi va buyurtma qilib bo'lmaydi.

## Mahsulot turlari (admin panel)
- **Oddiy:** nom, narx, rasm.
- **Hajmli:** "Hajm variantlari" belgilanib, har qatorga `nomi | narxi` yoziladi (masalan `Yarim | 35000`). Asosiy narx — birinchi qator.
- **Og'irlikli:** "Og'irlik bo'yicha sotiladi" belgilanadi; narx **1 kg** uchun yoziladi, minimal og'irlik gramm bilan.

## menu.json ga yangi mahsulot qo'shish (dasturchi uchun)
Vercel'da jonli menyu KV'da turadi. `data/menu.json` ga yangi kategoriya/mahsulot qo'shsangiz, ularga `"since": N` qo'ying va faylning yuqori darajasidagi `"seedVersion"` ni N ga ko'taring (oldingisidan katta). Deploydan keyin ular KV'dagi menyuga bir marta avtomatik qo'shiladi. Odatdagi o'zgarishlarni (narx, nom, o'chirish) admin paneldan qiling.

## Buyurtma qanday ishlaydi
- Narx serverda `data/menu.json` dan hisoblanadi (mijoz o'zgartira olmaydi). Xizmat haqi 8%.
- Telegramga yuborilmasa, buyurtma admin panelda "⚠️ botga yuborilmagan" belgisi bilan qoladi, 🔁 tugmasi bilan qayta yuboriladi.
- Internet yo'q bo'lsa, buyurtma brauzerda saqlanib, aloqa tiklanganda avtomatik yuboriladi (takrorlanmaydi).

## Suratlar
Fayllar `public/images/` da, `menu.json` da `image: "/images/<id>.jpg"`. Yangi foto: faylni shu papkaga tashlang va admin panelda yo'lini yozing.
`npm run images` — `imageSource` havolalaridan yuklab oladi (internet kerak).

## Bot buyruqlari (ixtiyoriy)
`/menu`, `/salads`, `/drinks`... ishlashi uchun webhook kerak: `npm run webhook -- https://sizning-sayt.vercel.app`
(Vercel'da `.env` o'rniga Environment Variables ga BOT_TOKEN, CHAT_ID, ADMIN_PASSWORD qo'ying.)

## Vercel + doimiy saqlash
Vercel'da fayllar vaqtinchalik. Menyu/buyurtmalar saqlanishi uchun Upstash Redis ulang (`KV_REST_API_URL`, `KV_REST_API_TOKEN`). Batafsil: `KV_SETUP.md`.

## Tuzilma
`server.js` (API + bot) · `storage.js` (fayl/Redis) · `data/menu.json` · `public/` (sayt, admin, suratlar, service worker) · `scripts/`

## Buyurtma Telegramga bormasa (Vercel)
Admin panel → Sozlamalar → **🤖 Telegram bot → "Ulanishni tekshirish"**. U Vercel serverining o'zidan turib tekshiradi:
- `BOT_TOKEN` yo'q / noto'g'ri → Vercel → Settings → Environment Variables, to'g'ri qiymatni yozing.
- `CHAT_ID` noto'g'ri / "chat not found" → botga Telegramda `/start` yozing, `getUpdates` dan olingan ID ni qo'ying.
- O'zgaruvchi o'zgartirilgach, **Deployments → Redeploy** qilish shart (aks holda eski qiymat ishlaydi).
- "✉️ Test xabar yuborish" tugmasi botga haqiqiy xabar yuboradi.
