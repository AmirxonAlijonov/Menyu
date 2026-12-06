/**
 * Ma'lumotlarni saqlash qatlami (storage layer)
 * --------------------------------------------------
 * Vercel serverless funksiyalari read-only filesystem va ephemeral
 * (vaqtinchalik) instansiyalarga ega. Shuning uchun admin panelida
 * qilingan o'zgarishlar boshqa instansiyaga (asosiy saytga) o'tmaydi.
 *
 * Bu modul muammoni hal qiladi:
 *   - Agar Vercel KV (doimiy saqlash) sozlangan bo'lsa -> KV ishlatiladi
 *     (barcha instansiyalar uchun bitta manba).
 *   - Aks holda -> mahalliy fayl (lokal ishlab chiqish uchun).
 */

const fs = require('fs');
const path = require('path');

// ============================================
// DEFAULT (FALLBACK) MA'LUMOTLAR
// --------------------------------------------------
// Vercel serverless (lambda) muhitida loyiha papkasi read-only bo'ladi va
// `data/` papkasi nft tomonidan trace qilinmasa lambda ichida bo'lmaydi.
// Shuning uchun `data/menu.json` va `data/orders.json` ni `require` orqali
// chaqiramiz — bu nft ularni lambda ga qo'shishini TA'MINLAYDI va ularni
// fallback sifatida ishlatamiz (fayl/KV o'qib bo'lmasa ham sayt ishlaydi).
// ============================================
let defaultMenuData = { categories: {}, items: {} };
let defaultOrdersData = [];

try {
    defaultMenuData = require('./data/menu.json');
    console.log('✅ Default menu ma\'lumotlari yuklandi (fallback)');
} catch (e) {
    console.warn('⚠️ data/menu.json require qilinmadi:', e.message);
}

try {
    defaultOrdersData = require('./data/orders.json');
    if (!Array.isArray(defaultOrdersData)) defaultOrdersData = [];
} catch (e) {
    console.warn('⚠️ data/orders.json require qilinmadi:', e.message);
}

const dataDir = path.join(__dirname, 'data');
try {
    if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
    }
} catch (e) {
    // Vercel lambda da /var/task read-only bo'lishi mumkin — bu xato
    // butun modulni yuklanishini to'xtatmasligi kerak (aksi holda server
    // umuman ishga tushmaydi va barcha funksiyalar ishlamay qoladi).
    console.warn('⚠️ data papkasini yaratib bo\'lmadi (ehtimol read-only):', e.message);
}

const menuDataPath = path.join(dataDir, 'menu.json');
const ordersDataPath = path.join(dataDir, 'orders.json');
const settingsDataPath = path.join(dataDir, 'settings.json');

// ============================================
// Vercel KV ulanishi (faqat env o'zgaruvchilari mavjud bo'lsa)
// ============================================
let kv = null;
let kvEnabled = false;

const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

if (KV_URL && KV_TOKEN) {
    try {
        // @vercel/kv eskirgan (deprecated) — o'rniga Upstash Redis (API bir xil: get/set)
        const { Redis } = require('@upstash/redis');
        kv = new Redis({ url: KV_URL, token: KV_TOKEN });
        kvEnabled = true;
        console.log('✅ Redis (KV) ulandi (doimiy saqlash faol)');
    } catch (e) {
        console.warn('⚠️ @upstash/redis paketi topilmadi, fayl saqlash ishlatiladi:', e.message);
    }
} else {
    if (process.env.VERCEL || process.env.NODE_ENV === 'production') {
        console.error('⚠️⚠️ OGOHLANTIRISH: Vercel (production) muhitida KV env o\'zgaruvchilari topilmadi!');
        console.error('⚠️⚠️ Admin o\'zgarishlari saqlanmaydi (fayl tizimi vaqtinchalik/ephemeral). Vercel KV ni ulang!');
        console.error('⚠️⚠️ Qo\'llanma: KV_SETUP.md faylini o\'qing yoki Vercel Dashboard → Storage → KV yarating va loyihaga ulang.');
    } else {
        console.log('ℹ️ KV env o\'zgaruvchilari topilmadi - mahalliy fayl saqlash ishlatiladi');
    }
}

// ============================================
// YORDAMCHI FUNKTSIYALAR (fayl)
// ============================================

function readFileJSON(filePath, fallback) {
    try {
        if (fs.existsSync(filePath)) {
            return JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
    } catch (e) {
        console.error('❌ Fayl o\'qish xatosi (' + filePath + '):', e.message);
    }
    return fallback;
}

function writeFileJSON(filePath, data) {
    try {
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
        return true;
    } catch (e) {
        // Vercel'da faylga yozish ruxsat etilmasligi mumkin - bu KV bilan to'ldiriladi
        console.error('❌ Faylga yozish xatosi (' + filePath + '):', e.message);
        return false;
    }
}

// ============================================
// MENU MA'LUMOTLARI
// ============================================

async function loadMenuData() {
    if (kvEnabled) {
        try {
            const data = await kv.get('menu');
            if (data) {
                console.log('✅ Menu KV dan yuklandi');
                return data;
            }
            // KV bo'sh - boshlang'ich ma'lumotni KV ga yozamiz (seed).
            // Fayl lambda da bo'lmasa ham bundled default ishlatiladi.
            const fileData = readFileJSON(menuDataPath, defaultMenuData);
            await kv.set('menu', fileData);
            console.log('✅ Menu boshlang\'ich ma\'lumotdan KV ga seed qilindi');
            return fileData;
        } catch (e) {
            console.error('❌ KV dan yuklash xatosi, fayl ishlatiladi:', e.message);
        }
    }
    const fileData = readFileJSON(menuDataPath, defaultMenuData);
    if (!fs.existsSync(menuDataPath)) {
        writeFileJSON(menuDataPath, fileData);
    }
    console.log('✅ Menu fayldan yuklandi');
    return fileData;
}

async function saveMenuData(data) {
    // Mahalliy faylga yozish (lokal ishlab chiqish uchun; Vercel'da xato bo'lsa e'tiborga olinmaydi)
    writeFileJSON(menuDataPath, data);

    if (kvEnabled) {
        try {
            await kv.set('menu', data);
            console.log('✅ Menu KV ga saqlandi');
        } catch (e) {
            console.error('❌ Menu KV ga saqlash xatosi:', e.message);
            // Xatoni yuqoriga o'tkazamiz, shunda admin "muvaffaqiyat" deb
            // adashmaydi va haqiqiy xato haqida xabardor bo'ladi.
            throw new Error('KV ga saqlashda xatolik: ' + e.message);
        }
    }
}

// ============================================
// BUYURTMALAR MA'LUMOTLARI
// ============================================

async function loadOrdersData() {
    if (kvEnabled) {
        try {
            const data = await kv.get('orders');
            if (data) {
                console.log('✅ Orders KV dan yuklandi');
                return data;
            }
            const fileData = readFileJSON(ordersDataPath, defaultOrdersData);
            await kv.set('orders', fileData);
            return fileData;
        } catch (e) {
            console.error('❌ Orders KV xatosi, fayl ishlatiladi:', e.message);
        }
    }
    return readFileJSON(ordersDataPath, defaultOrdersData);
}

async function saveOrdersData(data) {
    writeFileJSON(ordersDataPath, data);

    if (kvEnabled) {
        try {
            await kv.set('orders', data);
        } catch (e) {
            console.error('❌ Orders KV saqlash xatosi:', e.message);
            throw new Error('KV ga saqlashda xatolik: ' + e.message);
        }
    }
}

// ============================================
// SOZLAMALAR (admin paroli xeshi va h.k.)
// ============================================
const defaultSettings = { adminPasswordHash: null, passwordChangedAt: null };

async function loadSettings() {
    if (kvEnabled) {
        try {
            const data = await kv.get('settings');
            if (data) return data;
            const fileData = readFileJSON(settingsDataPath, defaultSettings);
            await kv.set('settings', fileData);
            return fileData;
        } catch (e) {
            console.error('❌ Settings KV xatosi, fayl ishlatiladi:', e.message);
        }
    }
    return readFileJSON(settingsDataPath, defaultSettings);
}

// Qaytaradi: true — saqlandi (doimiy), false — saqlab bo'lmadi (masalan Vercel'da KV yo'q)
async function saveSettings(data) {
    if (kvEnabled) {
        await kv.set('settings', data); // xato bo'lsa yuqoriga uzatiladi
        writeFileJSON(settingsDataPath, data);
        return true;
    }
    return writeFileJSON(settingsDataPath, data);
}

module.exports = {
    loadSettings,
    saveSettings,
    loadMenuData,
    saveMenuData,
    loadOrdersData,
    saveOrdersData,
    kvEnabled
};
