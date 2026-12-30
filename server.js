/**
 * Telegram Bot Server
 * Restoran menyusi uchun Telegram bot
 * 
 * O'rnatish uchun:
 * 1. Terminalda yozing: npm install
 * 2. Quyidagi o'zgaruvchilarni o'zingizning ma'lumotlaringizga o'zgartiring:
 *    - BOT_TOKEN: @BotFather dan olingan token
 *    - CHAT_ID: Sizning chat ID ngiz
 *    - ADMIN_PASSWORD: Admin paroli (zaxira; panelda o'zgartirilgan parol data/settings.json yoki KV da xesh ko'rinishida saqlanadi)
 * 3. Serverni ishga tushiring: node server.js
 */

require('dotenv').config();

// Ba'zi tarmoqlarda (IPv6 sozlamasi buzuq bo'lganda) Telegram'ga ulanish "ENOTFOUND / ECONNRESET / timeout"
// bilan yiqiladi. IPv4 ni birinchi tanlash buni hal qiladi (start buyrug'iga bog'liq emas).
try { require('dns').setDefaultResultOrder('ipv4first'); } catch (e) { /* eski Node versiyasi */ }
const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const crypto = require('crypto');

const app = express();
app.set('trust proxy', true); // Vercel / reverse proxy ortida haqiqiy IP olish uchun

// Oddiy xotira ichidagi limiter (spam va parol tanlashdan himoya)
const rateBuckets = new Map();
function rateLimit(key, max, windowMs) {
    const now = Date.now();
    const list = (rateBuckets.get(key) || []).filter(t => now - t < windowMs);
    if (list.length >= max) { rateBuckets.set(key, list); return false; }
    list.push(now);
    rateBuckets.set(key, list);
    if (rateBuckets.size > 5000) rateBuckets.clear();
    return true;
}

// Request logging middleware (helps debug Vercel issues)
app.use((req, res, next) => {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] ${req.method} ${req.url} - IP: ${req.ip || req.connection.remoteAddress || 'unknown'}`);
    next();
});

// Security headers (must be first)
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' 'unsafe-eval' https: data:; img-src 'self' https: data:; connect-src 'self' https:;");
    next();
});

// Prevent caching of admin panel (sensitive data, always fresh)
app.use((req, res, next) => {
    if (req.url.startsWith('/admin') || req.url.startsWith('/api/admin')) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
    }
    next();
});

// CORS
app.use(cors());
app.use(express.json());

// CORS headers middleware
app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    // Authorization (Bearer token) va Content-Type admin so'rovlari uchun majburiy.
    // Aks holda brauzer CORS preflight (OPTIONS) da ulardan foydalanishga ruxsat bermaydi
    // va DELETE/POST/PUT so'rovlari (masalan, buyurtmani o'chirish) bloklanadi.
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') {
        return res.sendStatus(200);
    }
    next();
});

// MIME type middleware for PWA files
app.use((req, res, next) => {
    if (req.url.endsWith('.webmanifest')) {
        res.setHeader('Content-Type', 'application/manifest+json');
    } else if (req.url.endsWith('.js') && !req.url.includes('node_modules')) {
        res.setHeader('Content-Type', 'application/javascript');
    } else if (req.url.endsWith('.css')) {
        res.setHeader('Content-Type', 'text/css');
    }
    next();
});

// ============================================
// MA'LUMOTLARNI YUKLASH (Vercel KV + fayl fallback)
// ============================================
const storage = require('./storage');
const phoneUtil = require('./phone');

// ---- Menyu ma'lumotlarini izchil holatga keltirish ----
// Narx matni (price) mijoz ko'radigan asosiy qiymat. Undan priceValue va og'irlik narxi (pricePerGram)
// hosil qilinadi — shunda admin narxni o'zgartirsa ham, sayt ko'rsatgan narx va hisoblangan narx bir xil bo'ladi.
// (Ilgari "Jiz" narxi 280,000 ko'rinib, hisob 260 so'm/gramm bo'yicha ketardi.)
function parseMenuPrice(v) {
    if (typeof v === 'number') return Math.round(v) || 0;
    return parseInt(String(v === undefined || v === null ? '' : v).replace(/[^\d]/g, ''), 10) || 0;
}

function normalizeMenuItem(item) {
    if (!item || typeof item !== 'object') return item;
    const pv = parseMenuPrice(item.price);
    if (pv > 0) item.priceValue = pv;

    const validSizes = item.sizes && typeof item.sizes === 'object'
        ? Object.keys(item.sizes).filter(k => item.sizes[k] && Number(item.sizes[k].price) > 0)
        : [];
    // Hajm belgilangan, lekin hajmlar yo'q — sinuvchi holat (masalan "Sok Viko"), hajm o'chiriladi
    if (item.hasSizes && validSizes.length === 0) item.hasSizes = false;
    // Hajm va og'irlik bir vaqtda bo'lmaydi
    if (item.hasSizes && item.hasWeight) item.hasWeight = false;

    if (item.hasWeight) {
        item.baseWeight = Number(item.baseWeight) > 0 ? Number(item.baseWeight) : 1000;
        item.minWeight = Number(item.minWeight) > 0 ? Number(item.minWeight) : 300;
        if (item.priceValue > 0) item.pricePerGram = item.priceValue / item.baseWeight;
    }
    return item;
}

function normalizeMenuData(data) {
    if (data && data.items) {
        Object.values(data.items).forEach(list => (Array.isArray(list) ? list : []).forEach(normalizeMenuItem));
    }
    return data;
}

let menuData = { categories: {}, items: {} };
let ordersData = [];
let settingsData = { adminPasswordHash: null, passwordChangedAt: null };

// ---- Yangi standart mahsulotlarni (menu.json) KV'dagi menyuga qo'shish ----
// Vercel'da jonli menyu KV'da turadi, shuning uchun menu.json'ga qo'shilgan yangi taomlar o'z-o'zidan ko'rinmaydi.
// Yangi kategoriya/mahsulotga `since: N` belgisi qo'yiladi va menu.json'ning `seedVersion` i N ga ko'tariladi.
// Bir marta qo'shiladi (id bo'yicha takrorlanmaydi); admin o'chirgan ESKI taomlar qaytmaydi, chunki
// faqat `since` si KV'dagi appliedSeedVersion'dan katta bo'lganlar qo'shiladi.
function mergeSeedMenu(live, seed) {
    if (!live || !seed || !seed.items) return false;
    const seedVer = Number(seed.seedVersion) || 0;
    const liveVer = Number(live.appliedSeedVersion) || 0;
    if (seedVer <= liveVer) return false;
    live.categories = live.categories || {};
    live.items = live.items || {};
    for (const [cid, cat] of Object.entries(seed.categories || {})) {
        if ((Number(cat.since) || 0) > liveVer && !live.categories[cid]) {
            live.categories[cid] = cat;
            if (!Array.isArray(live.items[cid])) live.items[cid] = [];
        }
    }
    const have = new Set(Object.values(live.items).flat().map(i => i && i.id));
    for (const [cid, list] of Object.entries(seed.items)) {
        if (!live.categories[cid]) continue;
        if (!Array.isArray(live.items[cid])) live.items[cid] = [];
        for (const item of (Array.isArray(list) ? list : [])) {
            if (item && (Number(item.since) || 0) > liveVer && !have.has(item.id)) {
                const copy = JSON.parse(JSON.stringify(item));
                // `after: <id>` — shu mahsulotdan keyin joylashtiriladi (yo'q bo'lsa, oxiriga)
                const pos = copy.after ? live.items[cid].findIndex(i => i && i.id === copy.after) : -1;
                if (pos >= 0) live.items[cid].splice(pos + 1, 0, copy); else live.items[cid].push(copy);
                have.add(item.id);
            }
        }
    }
    // Mavjud mahsulotlarga bir martalik tuzatishlar (faqat ko'rsatilgan maydonlar yoziladi)
    for (const patch of (Array.isArray(seed.seedPatches) ? seed.seedPatches : [])) {
        if (!patch || !patch.id || !patch.fields || (Number(patch.since) || 0) <= liveVer) continue;
        for (const list of Object.values(live.items)) {
            const target = (Array.isArray(list) ? list : []).find(i => i && i.id === patch.id);
            if (target) Object.assign(target, JSON.parse(JSON.stringify(patch.fields)));
        }
    }
    live.appliedSeedVersion = seedVer;
    return true;
}

async function applySeedUpdates() {
    if (!storage.kvEnabled) return; // fayl rejimida menu.json o'zi jonli menyu
    try {
        if (mergeSeedMenu(menuData, storage.loadBundledMenu())) {
            normalizeMenuData(menuData);
            await storage.saveMenuData(menuData);
            console.log(`✅ Menyuga yangi standart mahsulotlar qo'shildi (seedVersion ${menuData.appliedSeedVersion})`);
        }
    } catch (e) {
        console.error('⚠️ Yangi mahsulotlarni qo\'shib bo\'lmadi (keyingi so\'rovda qayta uriniladi):', e.message);
    }
}

// KV javob bermasa, bir necha soniya uni qayta-qayta kutmaymiz (xotiradagi ma'lumot bilan ishlaymiz)
let kvDownUntil = 0;
const KV_COOLDOWN_MS = 15000;
const markKvDown = () => { kvDownUntil = Date.now() + KV_COOLDOWN_MS; };
const kvIsDown = () => Date.now() < kvDownUntil;

function withTimeout(promise, ms, label) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timeout (${ms}ms)`)), ms); })
    ]).finally(() => clearTimeout(timer));
}

// Ma'lumotlarni startda yuklash. Har bir API so'rovi shu va'daning tugashini kutadi,
// shuning uchun server endi ishga tushayotgan paytda kelgan so'rov bo'sh menyu ko'rmaydi.
const initPromise = (async () => {
    const kvOn = storage.kvEnabled;
    // KV yoqilgan bo'lsa: faqat KV dan MUVAFFAQIYATLI o'qilgan ma'lumot asosiy hisoblanadi.
    // O'qib bo'lmasa, vaqtincha fayldagi nusxa ko'rsatiladi, lekin KV ga HECH NARSA yozilmaydi
    // (aks holda admin o'zgartirgan menyu eski fayl ma'lumoti bilan almashib ketardi).
    const fromKv = (fn) => withTimeout(fn({ strict: true }), 6000, 'KV');
    try {
        menuData = normalizeMenuData(kvOn ? await fromKv(storage.loadMenuData) : await storage.loadMenuData());
        if (kvOn) await applySeedUpdates();
        console.log('✅ Menu data loaded');
    } catch (e) {
        console.error('❌ Menu load xatosi:', e.message);
        if (kvOn) {
            markKvDown();
            menuData = normalizeMenuData(storage.loadBundledMenu() || menuData);
            console.warn('⚠️ KV dan o\'qib bo\'lmadi: vaqtincha fayldagi menyu ko\'rsatiladi, KV ga hech narsa yozilmaydi.');
        }
    }
    try {
        ordersData = (kvOn && !kvIsDown()) ? await fromKv(storage.loadOrdersData) : (kvOn ? storage.loadOrdersFile() : await storage.loadOrdersData());
        console.log('✅ Orders data loaded');
    } catch (e) {
        console.error('❌ Orders load xatosi:', e.message);
        if (kvOn) { markKvDown(); ordersData = storage.loadOrdersFile(); }
    }
    try {
        settingsData = (kvOn && !kvIsDown()) ? await fromKv(storage.loadSettings) : (kvOn ? storage.loadSettingsFile() : await storage.loadSettings());
    } catch (e) {
        console.error('❌ Settings load xatosi:', e.message);
        if (kvOn) { markKvDown(); settingsData = storage.loadSettingsFile(); }
    }
})();


// KV (doimiy saqlash) yoqilgan bo'lsa, Vercel'da bir nechta instance bo'lishi mumkin va admin o'zgartirgan
// ma'lumot hammasida bir xil bo'lishi kerak. Lekin har so'rovda uchala kalitni o'qish Upstash limitini tez
// tugatadi (bepul tarifda cheklangan), shuning uchun:
//   - har so'rov faqat o'ziga kerakli kalitni o'qiydi (need(...));
//   - o'qish natijasi qisqa muddat (TTL) xotirada turadi;
//   - yozuvchi so'rovlar (POST/PUT/DELETE) har doim yangisini o'qib, keyin o'zgartiradi;
//   - KV o'qilmasa, joriy xotiradagi ma'lumot saqlanadi (eski fayl ma'lumoti ustiga yozilmaydi).
const DATA_TTL_MS = { menu: 15000, orders: 5000, settings: 30000 };
const dataFreshAt = { menu: 0, orders: 0, settings: 0 };

async function refreshData(keys, force, seen, timeoutMs = 5000) {
    await initPromise;
    if (!storage.kvEnabled) return;
    for (const key of keys) {
        if (seen && seen.has(key)) continue;
        if (!force && Date.now() - dataFreshAt[key] < DATA_TTL_MS[key]) continue;
        if (kvIsDown()) continue; // KV yaqinda javob bermadi — xotiradagi nusxa ishlatiladi
        try {
            if (key === 'menu') {
                menuData = normalizeMenuData(await withTimeout(storage.loadMenuData({ strict: true }), timeoutMs, 'KV'));
                await applySeedUpdates();
            } else if (key === 'orders') {
                ordersData = await withTimeout(storage.loadOrdersData({ strict: true }), timeoutMs, 'KV');
            } else if (key === 'settings') {
                settingsData = await withTimeout(storage.loadSettings({ strict: true }), timeoutMs, 'KV');
            }
            dataFreshAt[key] = Date.now();
            if (seen) seen.add(key);
        } catch (err) {
            markKvDown();
            console.error(`❌ KV dan "${key}" o'qib bo'lmadi (xotiradagi nusxa ishlatiladi):`, err.message);
        }
    }
}

// timeoutMs: bitta KV o'qishi uchun ruxsat etilgan vaqt (buyurtma yo'lida qisqa — KV buyurtmani to'xtatmasligi kerak)
function needWithin(timeoutMs, ...keys) {
    return async (req, res, next) => {
        try {
            req._freshKeys = req._freshKeys || new Set();
            await refreshData(keys, req.method !== 'GET', req._freshKeys, timeoutMs);
        } catch (err) {
            console.error('❌ Ma\'lumotlarni yangilashda xato:', err.message);
        }
        next();
    };
}
const need = (...keys) => needWithin(5000, ...keys);

// O'zgartiruvchi (POST/PUT/DELETE) admin so'rovlari uchun: KV dan yangi ma'lumot o'qilmagan bo'lsa, so'rov rad etiladi,
// chunki eski xotira nusxasi asosida saqlash KV dagi haqiqiy (boshqa instance yozgan) ma'lumotni o'chirib yuborardi.
function needStrict(...keys) {
    const base = needWithin(5000, ...keys);
    return async (req, res, next) => {
        await base(req, res, async () => {
            if (storage.kvEnabled && req.method !== 'GET' && !keys.every(k => req._freshKeys && req._freshKeys.has(k))) {
                return res.status(503).json({
                    success: false,
                    error: "Saqlash bazasi (KV) bilan aloqa yo'q — o'zgarish saqlanmadi (eski ma'lumot ustiga yozib yubormaslik uchun). Biroz kutib qayta urinib ko'ring.",
                    code: 'KV_UNREACHABLE'
                });
            }
            next();
        });
    };
}

// ============================================
// JOYLASHUV SOZLAMALARI (admin paneldan boshqariladi)
// ============================================
const DEFAULT_LOCATIONS = {
    stol:   { enabled: true, label: 'Stol', max: 18 },
    kabina: { enabled: true, label: 'Kabina', max: 3 },
    tabcha: { enabled: true, label: 'Tabchan (karavot)', max: 3 },
    divan:  { enabled: true, label: 'Divan', max: 4 },
    self:   { enabled: true, label: "O'zi xizmat (olib ketish)", noFee: true }
};
function normalizeLocations(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const out = {};
    for (const key of Object.keys(DEFAULT_LOCATIONS)) {
        const d = DEFAULT_LOCATIONS[key];
        const r = src[key] && typeof src[key] === 'object' ? src[key] : {};
        const label = typeof r.label === 'string' && r.label.trim() ? r.label.trim().slice(0, 40) : d.label;
        const item = { enabled: r.enabled === undefined ? d.enabled : r.enabled === true, label };
        if (key === 'self') {
            item.noFee = r.noFee === undefined ? d.noFee : r.noFee === true;
        } else {
            const m = parseInt(r.max, 10);
            item.max = Number.isInteger(m) ? Math.min(99, Math.max(1, m)) : d.max;
        }
        out[key] = item;
    }
    return out;
}
function getLocations() { return normalizeLocations(settingsData && settingsData.locations); }

app.use('/api/', async (req, res, next) => { req._t0 = Date.now(); await initPromise; next(); });
app.use('/api/menu', need('menu'));
app.use('/api/order', needWithin(2000, 'menu', 'orders', 'settings'));
app.use('/api/locations', need('settings'));
app.use('/api/admin/menu', needStrict('menu'));
app.use('/api/admin/categories', needStrict('menu'));
app.use('/api/admin/orders', needStrict('orders'));
app.use('/api/admin/password', needStrict('settings'));
app.use('/api/admin/locations', needStrict('settings'));
app.use('/api/theme', need('settings'));
app.use('/api/admin/theme', needStrict('settings'));
app.use('/api/admin', need('settings'));

// ============================================
// KONFIGURATSIYA
// ============================================

// Vercel'da qiymat qo'shtirnoq yoki ortiqcha bo'sh joy/yangi qator bilan kiritilgan bo'lsa ham to'g'ri o'qiladi
const cleanEnv = v => String(v || '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
const BOT_TOKEN = cleanEnv(process.env.BOT_TOKEN);
const CHAT_ID = cleanEnv(process.env.CHAT_ID);
// CHAT_ID da bir nechta chat bo'lishi mumkin (vergul bilan): shaxsiy chat + ofitsiantlar guruhi
const CHAT_IDS = CHAT_ID.split(/[,;\s]+/).map(x => x.trim()).filter(Boolean);
const ALLOWED_USERS = process.env.ALLOWED_USERS ? process.env.ALLOWED_USERS.split(',').map(x => x.trim()).filter(Boolean) : [];
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';

// XAVFSIZLIK: parol kodda yozilmaydi. Faqat .env / Vercel environment dan olinadi.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
initPromise.then(() => {
    if (!adminAuthConfigured()) {
        console.warn('⚠️ Admin paroli sozlanmagan — .env ga ADMIN_PASSWORD=... qo\'shing (yoki data/settings.json).');
    }
});

// Stateless admin session tokens (Vercel serverless da ulanishlar holatsiz bo'ladi,
// shuning uchun xotira ichidagi Map ishlamaydi. Token HMAC bilan imzolanadi va
// har qanday instansiyada bir xil tekshiriladi).
// ---- Admin autentifikatsiyasi ----
// Parol kodda saqlanmaydi. Panelda o'rnatilgan parol scrypt xeshi ko'rinishida saqlanadi
// (data/settings.json yoki KV). Xesh bo'lmasa, zaxira sifatida ADMIN_PASSWORD (.env) ishlatiladi.
const ENV_SESSION_SECRET = process.env.SESSION_SECRET || '';
const RANDOM_SECRET = crypto.randomBytes(32).toString('hex');

function safeEqual(a, b) {
    const ha = crypto.createHash('sha256').update(String(a)).digest();
    const hb = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
}

function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(password, salt, 64);
    return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPasswordHash(password, stored) {
    try {
        const [alg, saltHex, hashHex] = String(stored).split('$');
        if (alg !== 'scrypt') return false;
        const hash = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
        return crypto.timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
    } catch (e) {
        return false;
    }
}

function adminAuthConfigured() {
    return !!(settingsData.adminPasswordHash || ADMIN_PASSWORD);
}

function verifyAdminPassword(password) {
    if (!password || typeof password !== 'string') return false;
    if (settingsData.adminPasswordHash) return verifyPasswordHash(password, settingsData.adminPasswordHash);
    if (ADMIN_PASSWORD) return safeEqual(password, ADMIN_PASSWORD);
    return false;
}

// Sessiya kaliti parol xeshiga bog'liq: parol o'zgarsa, eski tokenlarning hammasi bekor bo'ladi.
function sessionKey() {
    const base = ENV_SESSION_SECRET || BOT_TOKEN || RANDOM_SECRET;
    return crypto.createHash('sha256')
        .update('session:' + base + ':' + (settingsData.adminPasswordHash || ADMIN_PASSWORD || ''))
        .digest('hex');
}

function createSessionToken() {
    const payload = { exp: Date.now() + 24 * 60 * 60 * 1000 }; // 24 soat
    const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', sessionKey()).update(data).digest('base64url');
    return `${data}.${sig}`;
}

function verifySessionToken(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return false;
    const [data, sig] = token.split('.');
    const expected = crypto.createHmac('sha256', sessionKey()).update(data).digest('base64url');
    if (!sig || !safeEqual(sig, expected)) return false;
    try {
        const payload = JSON.parse(Buffer.from(data, 'base64url').toString());
        return Date.now() <= payload.exp;
    } catch {
        return false;
    }
}

// Environment validation
if (!BOT_TOKEN || CHAT_IDS.length === 0) {
    console.warn('⚠️ Diqqat: BOT_TOKEN yoki CHAT_ID o\'rnatilmagan!');
    console.warn('   .env faylini yarating yoki Vercel environment variable\'larini sozlang.');
    console.warn('   Qo\'llanma: README.md fayliga qarang.');
} else {
    console.log('✅ Telegram bot konfiguratsiyasi topildi');
}

// ============================================
// ADMIN AUTHENTICATION MIDDLEWARE
// ============================================

function requireAdmin(req, res, next) {
    const sessionId = req.headers.authorization?.replace('Bearer ', '') || req.query.session;

    if (!verifySessionToken(sessionId)) {
        return res.status(401).json({ error: 'Ruxsat berilmagan. Iltimos, tizimga kiring.' });
    }

    next();
}

// Async route lar uchun xato ushlash wrapper'i. Aks holda async funksiyadagi
// reject Express tomonidan ushlanmaydi va so'rov "osilib" qoladi.
function asyncHandler(fn) {
    return (req, res, next) => {
        Promise.resolve(fn(req, res, next)).catch(next);
    };
}

// ============================================
// API ROUTES
// ============================================

// ============================================
// BUYURTMA YORDAMCHI FUNKSIYALARI
// ============================================

const MAX_ORDER_ITEMS = 50;
const MAX_QTY = 99;

// Menyudan mahsulotni ID bo'yicha topish
function findMenuItemById(id) {
    if (!id || !menuData || !menuData.items) return null;
    for (const category in menuData.items) {
        const found = (menuData.items[category] || []).find(i => i.id === id);
        if (found) return found;
    }
    return null;
}

// Xizmat haqi (8%): mijoz saytda ko'radigan hisob bilan BIR XIL yaxlitlash
// (500 dan katta qoldiq yuqoriga, kichik pastga — 1000 so'mgacha).
function calcServiceFee(total) {
    const raw = total * 0.08;
    const remainder = raw % 1000;
    return remainder >= 500 ? Math.ceil(raw / 1000) * 1000 : Math.floor(raw / 1000) * 1000;
}

// Toshkent vaqti (Vercel serveri UTC da ishlaydi, shuning uchun vaqt zonasini aniq beramiz)
function formatTashkentTime(date = new Date()) {
    try {
        const parts = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: 'numeric',
            hour: '2-digit', minute: '2-digit', hour12: false
        }).formatToParts(date).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
        return `${parts.day}.${parts.month}.${parts.year} ${parts.hour}:${parts.minute}`;
    } catch (e) {
        return date.toISOString();
    }
}

/**
 * Buyurtma qatorini tekshirish va narxni SERVER tomonida hisoblash.
 * - itemId bo'lsa: narx menyudan olinadi (mijoz narxni o'zgartira olmaydi,
 *   admin narxni o'zgartirsa eski savat ham to'g'ri hisoblanadi).
 * - itemId bo'lmasa (eski mijoz / offline navbat): mijoz yuborgan narx ishlatiladi.
 * Qaytaradi: { ok:true, line } yoki { ok:false, error }
 */
function buildOrderLine(raw) {
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'Noto\'g\'ri mahsulot ma\'lumoti' };

    const quantity = parseInt(raw.quantity, 10);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QTY) {
        return { ok: false, error: `Miqdor 1 dan ${MAX_QTY} gacha bo'lishi kerak` };
    }

    const menuItem = findMenuItemById(raw.itemId);
    let product = String(raw.product || '').trim().slice(0, 120);

    // XAVFSIZLIK: HAR BIR qator menyudagi haqiqiy mahsulotga ishora qilishi SHART.
    // itemId bo'lmasa yoki menyuda topilmasa — bu qator butunlay rad etiladi.
    // (Ilgari itemId bo'lmaganda mijoz yuborgan 'price' ishlatilardi — bu orqali
    //  hujumchi to'g'ridan-to'g'ri /api/order ga so'rov yuborib, istalgan mahsulotga
    //  istalgan narxni (masalan 1 so'm) qo'yishi mumkin edi. Endi bu yo'l yopiq.)
    if (!raw.itemId || !menuItem) {
        return { ok: false, error: `"${product || 'Mahsulot'}" menyuda topilmadi yoki o'chirilgan. Savatni yangilang.` };
    }
    if (menuItem.available === false) {
        return { ok: false, error: `"${menuItem.title}" hozircha mavjud emas` };
    }

    let unitPrice = 0;
    let variant = '';
    const verified = true;
    product = menuItem.title;

    if (menuItem.hasSizes && menuItem.sizes && Object.keys(menuItem.sizes).length > 0) {
        const sizeKey = raw.size && menuItem.sizes[raw.size] ? raw.size : Object.keys(menuItem.sizes)[0];
        const sizeData = menuItem.sizes[sizeKey];
        unitPrice = parsePrice(sizeData.price);
        variant = sizeData.desc || sizeKey;
    } else if (menuItem.hasWeight && menuItem.pricePerGram) {
        const minW = parseInt(menuItem.minWeight, 10) || 100;
        const weight = parseInt(raw.weight, 10) || parseInt(menuItem.baseWeight, 10) || 1000;
        if (weight < minW || weight > 20000) {
            return { ok: false, error: `"${menuItem.title}" uchun og'irlik ${minW} g dan kam bo'lmasligi kerak` };
        }
        unitPrice = Math.round(weight * Number(menuItem.pricePerGram));
        variant = `${weight} g`;
    } else {
        unitPrice = parsePrice(menuItem.price) || parsePrice(menuItem.priceValue);
    }

    if (!unitPrice || unitPrice < 0) {
        return { ok: false, error: `"${product}" narxi aniqlanmadi` };
    }

    const name = variant && !product.includes(`(${variant})`) ? `${product} (${variant})` : product;
    return {
        ok: true,
        line: {
            itemId: menuItem.id,
            product: name,
            quantity,
            unitPrice,
            price: formatPrice(unitPrice), // admin panel / eski format bilan moslik
            lineTotal: unitPrice * quantity,
            verified
        }
    };
}

// Telegramga yuboriladigan buyurtma matni (HTML rejimi — xavfsiz va sodda)
function buildOrderMessage(order) {
    const e = escapeHtml;
    let text = `📦 <b>YANGI BUYURTMA</b> #${e(order.shortId)}\n\n`;

    order.items.forEach((item, i) => {
        text += `${i + 1}. <b>${e(item.product)}</b>\n`;
        text += `    ${item.quantity} × ${formatPrice(item.unitPrice)} = ${formatPrice(item.lineTotal)}\n`;
    });

    text += `\n━━━━━━━━━━━━━━━━━━\n`;
    text += `🧾 Mahsulotlar: ${formatPrice(order.totalAmount)}\n`;
    text += (order.selfService && !order.serviceFee) ? `📊 Xizmat haqi: yo'q (o'zi xizmat)\n` : `📊 Xizmat haqi (8%): ${formatPrice(order.serviceFee)}\n`;
    if (order.cashbackUsed) text += `🎁 Keshbek: −${formatPrice(order.cashbackUsed)}\n`;
    text += `💳 <b>Jami to'lov: ${formatPrice(order.finalTotal)}</b>\n`;
    text += `━━━━━━━━━━━━━━━━━━\n`;

    if (order.divanNumber) text += `🛋️ Divan raqami: <b>${e(order.divanNumber)}</b>\n`;
    else if (order.tabchaNumber) text += `🛏️ Tabchan raqami: <b>${e(order.tabchaNumber)}</b>\n`;
    else if (order.kabinaNumber) text += `🚪 Kabina raqami: <b>${e(order.kabinaNumber)}</b>\n`;
    else if (order.tableNumber) text += `🪑 Stol raqami: <b>${e(order.tableNumber)}</b>\n`;
    else if (order.selfService) {
        text += `🚶 <b>O'zi xizmat (olib ketadi)</b>\n`;
        if (order.phone) {
            text += `📞 Telefon: <b>${e(phoneUtil.formatPhone(order.phone))}</b>\n`;
            text += `🔑 Buyurtmani olib ketishda mijoz shu raqamni aytadi\n`;
        }
    }
    else if (order.address) text += `📍 Manzil: ${e(order.address)}\n`;

    if (order.comment) text += `💬 Izoh: ${e(order.comment)}\n`;
    text += `⏰ Vaqt: ${formatTashkentTime(new Date(order.createdAt))}`;
    return text;
}

// ============================================
// BUYURTMA YUBORISH API
// ============================================
app.post('/api/order', async (req, res) => {
    // Telegram sozlanmagan bo'lsa — mijozga aniq xabar
    if (!BOT_TOKEN || CHAT_IDS.length === 0) {
        console.warn('⚠️ BOT_TOKEN yoki CHAT_ID o\'rnatilmagan! Buyurtma qabul qilinmadi.');
        return res.status(503).json({
            success: false,
            error: 'Xizmat vaqtincha mavjud emas. Telegram bot konfiguratsiyasi topilmadi.',
            code: 'BOT_NOT_CONFIGURED'
        });
    }

    // Spamdan himoya: bitta IP dan daqiqasiga 10 ta buyurtma
    if (!rateLimit('order:' + (req.ip || 'unknown'), 10, 60 * 1000)) {
        return res.status(429).json({ success: false, error: 'Juda ko\'p so\'rov. Bir daqiqadan so\'ng urinib ko\'ring.' });
    }

    try {
        const body = req.body || {};
        const { items, tableNumber, kabinaNumber, tabchaNumber, divanNumber, address } = body;

        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ success: false, error: 'Mahsulotlar kiritilmagan' });
        }
        if (items.length > MAX_ORDER_ITEMS) {
            return res.status(400).json({ success: false, error: 'Bitta buyurtmada juda ko\'p mahsulot' });
        }

        // Har bir qatorni tekshirish + narxni hisoblash
        const lines = [];
        for (const raw of items) {
            const result = buildOrderLine(raw);
            if (!result.ok) {
                return res.status(400).json({ success: false, error: result.error });
            }
            lines.push(result.line);
        }

        // Joylashuvni admin sozlamalari bo'yicha tekshirish
        const LOC = getLocations();
        const selfService = body.selfService === true;
        // Olib ketadigan mijozning telefon raqami: buyurtmani topshirishda mijoz shu raqamni aytadi
        const phone = selfService ? phoneUtil.normalizePhone(body.phone) : null;
        const locError = (() => {
            if (selfService) {
                if (!LOC.self.enabled) return "O'zi xizmat hozir mavjud emas";
                if (!phone) return "Olib ketish uchun telefon raqamingizni kiriting (+998 XX XXX XX XX)";
                return null;
            }
            for (const [key, val] of [['stol', tableNumber], ['kabina', kabinaNumber], ['tabcha', tabchaNumber], ['divan', divanNumber]]) {
                if (val === undefined || val === null || val === '') continue;
                const cfg = LOC[key];
                if (!cfg.enabled) return `${cfg.label} hozir mavjud emas`;
                const n = String(val).trim();
                if (!/^\d{1,2}$/.test(n) || Number(n) < 1 || Number(n) > cfg.max) return `${cfg.label} raqami 1 dan ${cfg.max} gacha bo'lishi kerak`;
            }
            return null;
        })();
        if (locError) return res.status(400).json({ success: false, error: locError });

        const clean = (v, n = 80) => (v === undefined || v === null || v === '') ? null : String(v).trim().slice(0, n);
        const totalAmount = lines.reduce((sum, l) => sum + l.lineTotal, 0);
        // O'zi xizmat qilsa (admin sozlamasiga qarab) xizmat haqi qo'shilmaydi
        const serviceFee = (selfService && LOC.self.noFee) ? 0 : calcServiceFee(totalAmount);
        const finalTotal = totalAmount + serviceFee;

        // Takroriy yuborishdan himoya (mijoz qayta bosganda / tarmoq uzilib qayta urinsa)
        const clientOrderId = /^[A-Za-z0-9_-]{8,64}$/.test(String(body.clientOrderId || '')) ? String(body.clientOrderId) : null;
        let order = clientOrderId ? ordersData.find(o => o.clientOrderId === clientOrderId) : null;

        if (order && order.telegramSent) {
            console.log('↩️ Takroriy buyurtma (allaqachon yuborilgan):', order.id);
            return res.json({ success: true, duplicate: true, message: 'Buyurtma yuborilgan', orderId: order.id });
        }

        const now = new Date().toISOString();
        if (!order) {
            const orderId = `order_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
            order = {
                id: orderId,
                shortId: orderId.slice(-4).toUpperCase(),
                clientOrderId,
                items: lines,
                tableNumber: clean(tableNumber),
                kabinaNumber: clean(kabinaNumber),
                tabchaNumber: clean(tabchaNumber),
                divanNumber: clean(divanNumber),
                address: clean(address, 200),
                selfService,
                phone,
                comment: clean(body.comment, 200),
                account: cashback.phoneFromToken(body.accountToken),
                totalAmount,
                serviceFee,
                finalTotal,
                status: 'pending',
                telegramSent: false,
                timestamp: now,
                createdAt: now
            };
            ordersData.push(order);
        }

        // Keshbek: summani faqat server hisoblaydi (brauzerdan kelgan raqamga ishonilmaydi)
        if (order.account && (body.useCashback === true || order.wantsCashback)) {
            order.wantsCashback = true;
            try {
                order.cashbackUsed = await cashback.hold(order);
            } catch (e) {
                console.error('Keshbek ushlashda xato:', e.message);
                return res.status(503).json({ success: false, error: "Keshbek hozir ishlamayapti. Uni o'chirib, qayta buyurtma bering." });
            }
            order.finalTotal = order.totalAmount + order.serviceFee - order.cashbackUsed;
        }

        // ASOSIY MAQSAD: avval Telegramga yuboramiz.
        // Vercel funksiyasi ~10 soniya: Telegram'ga qolgan vaqt hisobi (KV o'qishi ancha vaqt olgan bo'lsa ham sig'sin)
        const budgetMs = process.env.VERCEL ? Math.max(3000, 9300 - (Date.now() - (req._t0 || Date.now()))) : undefined;
        const tg = await sendToTelegram(buildOrderMessage(order), null, { budgetMs });
        // Yuborilmadi: keshbek darhol qaytariladi, qayta urinishda yana ushlanadi
        if (!tg.ok && order.cashbackUsed) {
            await cashback.release(order.id).catch(e => console.error('Keshbek qaytarishda xato:', e.message));
            order.cashbackUsed = 0;
            order.finalTotal = order.totalAmount + order.serviceFee;
        }
        order.telegramSent = tg.ok;
        order.telegramError = tg.ok ? null : ((tg.hint ? tg.hint + ' | ' : '') + tg.error);
        order.updatedAt = new Date().toISOString();

        // Saqlash xatosi (masalan KV) Telegramga yuborilgan buyurtmani "xato" qilib ko'rsatmasligi kerak
        // KV osilib qolsa ham javob kechikmasligi uchun saqlash vaqt bilan cheklanadi
        if (!storage.kvEnabled || !kvIsDown()) {
            try {
                await withTimeout(storage.saveOrdersData(ordersData), 2500, 'KV saqlash');
            } catch (saveErr) {
                if (storage.kvEnabled) markKvDown();
                console.error('⚠️ Buyurtmani saqlashda xato (Telegram natijasiga ta\'sir qilmaydi):', saveErr.message);
            }
        }

        if (tg.ok) {
            console.log(`✅ Buyurtma #${order.shortId} Telegramga yuborildi (${order.items.length} ta mahsulot, ${order.finalTotal} so'm)`);
            return res.json({ success: true, message: 'Buyurtma yuborildi!', orderId: order.id, shortId: order.shortId, cashbackUsed: order.cashbackUsed || 0, finalTotal: order.finalTotal });
        }

        console.error(`❌ Buyurtma #${order.shortId} Telegramga yuborilmadi: ${tg.error}`);
        return res.status(502).json({
            success: false,
            error: 'Buyurtma botga yuborilmadi. Iltimos, qayta urinib ko\'ring yoki ofitsiantga ayting.',
            orderId: order.id,
            retryable: true,
            code: tg.code || 'TG_NET',
            detail: String(tg.error || '').slice(0, 200)
        });
    } catch (error) {
        console.error('❌ /api/order xatosi:', error);
        return res.status(500).json({ success: false, error: 'Server xatosi. Qayta urinib ko\'ring.', code: 'SRV' });
    }
});

// Health check endpoint (for debugging Vercel deployment)
app.get('/api/health', (req, res) => {
    console.log('🔍 Health check requested from:', req.ip || req.connection.remoteAddress);
    const health = {
        status: 'ok',
        timestamp: new Date().toISOString(),
        botConfigured: !!(BOT_TOKEN && CHAT_IDS.length > 0),
        environment: process.env.NODE_ENV || 'development',
        nodeEnv: process.env.NODE_ENV,
        hasBotToken: !!BOT_TOKEN,
        hasChatId: !!CHAT_ID,
        menuItemsCount: Object.values(menuData.items || {}).flat().length
    };
    res.json(health);
});

// Debug endpoint — faqat admin uchun (ilgari hamma ochiq edi va server ma'lumotlarini ko'rsatardi)
app.get('/api/debug', requireAdmin, (req, res) => {
    res.json({
        env: {
            NODE_ENV: process.env.NODE_ENV || 'not set',
            BOT_TOKEN_SET: !!BOT_TOKEN,
            CHAT_IDS_COUNT: CHAT_IDS.length,
            ALLOWED_USERS_COUNT: ALLOWED_USERS.length,
            KV_ENABLED: !!storage.kvEnabled
        },
        server: { uptime: process.uptime(), platform: process.platform }
    });
});

// Saqlash bazasi (KV/Redis) holatini tekshirish (admin): yozib-o'qib ko'radi va sababini tushuntiradi
// Joylashuv sozlamalari: mijoz saytiga ochiq (faqat shu bo'lim, parol xeshi chiqmaydi)
app.get('/api/locations', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(getLocations());
});
app.get('/api/admin/locations', requireAdmin, (req, res) => res.json(getLocations()));
app.put('/api/admin/locations', requireAdmin, asyncHandler(async (req, res) => {
    const locations = normalizeLocations(req.body);
    if (!Object.values(locations).some(l => l.enabled)) {
        return res.status(400).json({ error: "Kamida bitta joylashuv turi yoqilgan bo'lishi kerak" });
    }
    const next = { ...settingsData, locations };
    let persisted = false;
    try { persisted = await storage.saveSettings(next); } catch (e) { console.error('Joylashuvni saqlash xatosi:', e.message); }
    if (!persisted) {
        return res.status(500).json({ error: "Saqlab bo'lmadi (Vercel'da doimiy saqlash uchun KV/Redis ulang)." });
    }
    settingsData = next;
    res.json({ success: true, locations });
}));

// ===== FASL MAVZULARI (admin paneldan boshqariladi) =====
function normalizeTheme(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const pick = (obj, keys, len, ok) => Object.fromEntries(keys.map(k => [k, String((obj || {})[k] || '').trim().slice(0, len)]).filter(([, v]) => v && ok(v)));
    const seasons = ['winter', 'spring', 'summer', 'autumn'];
    return {
        enabled: r.enabled !== false, effects: r.effects !== false, music: r.music !== false,
        mode: seasons.includes(r.mode) ? r.mode : 'auto',
        shift: Number.isInteger(r.shift) && r.shift >= 0 && r.shift < 12 ? r.shift : 0,
        greetings: pick(r.greetings, seasons, 120, v => !/[<>]/.test(v)),
        tracks: pick(r.tracks, Array.from({ length: 12 }, (_, i) => String(i + 1)), 500, v => /^(https:\/\/|\/(?!\/))/.test(v))
    };
}
app.get('/api/theme', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(normalizeTheme(settingsData && settingsData.theme));
});
app.put('/api/admin/theme', requireAdmin, asyncHandler(async (req, res) => {
    const theme = normalizeTheme(req.body);
    const next = { ...settingsData, theme };
    let persisted = false;
    try { persisted = await storage.saveSettings(next); } catch (e) { console.error('Mavzuni saqlash xatosi:', e.message); }
    if (!persisted) return res.status(500).json({ error: "Saqlab bo'lmadi (Vercel'da KV/Redis ulang)." });
    settingsData = next;
    res.json({ success: true, theme });
}));

app.get('/api/admin/kv-status', requireAdmin, asyncHandler(async (req, res) => {
    const ping = await storage.kvPing();
    res.json({
        ...ping,
        onVercel: !!process.env.VERCEL,
        ordersCount: ordersData.length,
        ordersKB: Math.round(JSON.stringify(ordersData).length / 1024),
        menuKB: Math.round(JSON.stringify(menuData).length / 1024)
    });
}));

// Telegram ulanishini tekshirish (admin): botga test xabar yuboradi
app.post('/api/admin/telegram-test', requireAdmin, asyncHandler(async (req, res) => {
    if (!BOT_TOKEN || CHAT_IDS.length === 0) {
        return res.status(503).json({ success: false, error: 'BOT_TOKEN yoki CHAT_ID o\'rnatilmagan', hint: 'Vercel → Environment Variables ga BOT_TOKEN va CHAT_ID ni qo\'shing, so\'ng Redeploy qiling.' });
    }
    const tg = await sendToTelegram(`✅ <b>Test xabar</b>\nMenyu sayti Telegram botga ulangan.\n⏰ ${formatTashkentTime()}`);
    res.status(tg.ok ? 200 : 502).json({ success: tg.ok, error: tg.ok ? undefined : tg.error, hint: tg.ok ? undefined : tg.hint });
}));

// Telegram sozlamalarini server (Vercel) tomonidan tekshirish: token, bot, har bir chat. Token ko'rsatilmaydi.
app.get('/api/admin/telegram-status', requireAdmin, asyncHandler(async (req, res) => {
    const out = {
        node: process.version,
        region: process.env.VERCEL_REGION || null,
        onVercel: !!process.env.VERCEL,
        tokenSet: !!BOT_TOKEN,
        tokenFormatOk: /^\d{6,12}:[\w-]{30,}$/.test(BOT_TOKEN),
        chatsConfigured: CHAT_IDS.length,
        bot: null,
        chats: []
    };
    const call = (method, params) => axios.get(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, { params, timeout: 5000 });
    if (BOT_TOKEN) {
        try {
            const r = await call('getMe');
            out.bot = { ok: true, username: r.data.result.username, name: r.data.result.first_name };
        } catch (e) {
            const i = telegramErrorInfo(e);
            out.bot = { ok: false, error: i.text, hint: i.hint };
        }
    }
    if (out.bot && out.bot.ok) {
        out.chats = await Promise.all(CHAT_IDS.map(async (id) => {
            try {
                const r = await call('getChat', { chat_id: id });
                return { id, ok: true, name: r.data.result.first_name || r.data.result.title || '' };
            } catch (e) {
                const i = telegramErrorInfo(e);
                return { id, ok: false, error: i.text, hint: i.hint };
            }
        }));
    }
    res.json(out);
}));

// ============================================
// MENYU API (Public)
// ============================================

// Get full menu
app.get('/api/menu', (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); // admin o'zgartirsa, mijoz darhol yangisini ko'rsin
    res.json(menuData);
});

// Get menu by category
app.get('/api/menu/:category', (req, res) => {
    const category = req.params.category;
    if (menuData.items && menuData.items[category]) {
        res.json(menuData.items[category]);
    } else {
        res.status(404).json({ error: 'Kategoriya topilmadi' });
    }
});

// ============================================
// ADMIN AUTHENTICATION API
// ============================================

// Admin login
app.post('/api/admin/login', (req, res) => {
    if (!adminAuthConfigured()) {
        return res.status(503).json({ error: 'Admin paroli sozlanmagan (.env dagi ADMIN_PASSWORD yoki data/settings.json).' });
    }
    // Parolni tanlab topishdan himoya: 10 daqiqada 8 ta urinish
    if (!rateLimit('login:' + (req.ip || 'unknown'), 8, 10 * 60 * 1000)) {
        return res.status(429).json({ error: 'Juda ko\'p urinish. Birozdan so\'ng qayta urinib ko\'ring.' });
    }
    const password = (req.body && typeof req.body.password === 'string') ? req.body.password : '';

    if (verifyAdminPassword(password)) {
        const sessionId = createSessionToken();
        const expires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

        console.log('✅ Admin login successful');
        res.json({
            success: true,
            session: sessionId,
            expires: expires.toISOString()
        });
    } else {
        console.log('❌ Admin login failed - wrong password');
        res.status(401).json({ error: 'Noto\'g\'ri parol' });
    }
});

// ---- Parolni boshqarish ----
// Parol xesh ko'rinishida saqlanadi, shuning uchun uni "ko'rib" bo'lmaydi (bu xavfsizlik uchun).
app.get('/api/admin/password-info', requireAdmin, (req, res) => {
    res.json({
        source: settingsData.adminPasswordHash ? 'custom' : 'env',
        changedAt: settingsData.passwordChangedAt || null,
        envFallbackAvailable: !!ADMIN_PASSWORD,
        persistent: !!(storage.kvEnabled || !process.env.VERCEL)
    });
});

app.post('/api/admin/password', requireAdmin, asyncHandler(async (req, res) => {
    if (!rateLimit('pw:' + (req.ip || 'unknown'), 8, 10 * 60 * 1000)) {
        return res.status(429).json({ error: 'Juda ko\'p urinish. Birozdan so\'ng qayta urinib ko\'ring.' });
    }
    const { currentPassword, newPassword } = req.body || {};
    if (!verifyAdminPassword(currentPassword)) {
        return res.status(401).json({ error: 'Joriy parol noto\'g\'ri' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 6 || newPassword.length > 100) {
        return res.status(400).json({ error: 'Yangi parol kamida 6 ta belgidan iborat bo\'lishi kerak' });
    }
    const next = { ...settingsData, adminPasswordHash: hashPassword(newPassword), passwordChangedAt: new Date().toISOString() };
    let persisted = false;
    try { persisted = await storage.saveSettings(next); } catch (e) { console.error('Parolni saqlash xatosi:', e.message); }
    if (!persisted) {
        return res.status(500).json({ error: 'Parolni saqlab bo\'lmadi (Vercel\'da doimiy saqlash uchun KV/Redis ulang).' });
    }
    settingsData = next;
    console.log('🔑 Admin paroli o\'zgartirildi');
    // Eski sessiyalar bekor bo'ldi — joriy foydalanuvchiga yangi token beramiz
    res.json({ success: true, session: createSessionToken(), expires: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() });
}));

// Panelda o'rnatilgan parolni o'chirib, .env dagi ADMIN_PASSWORD ga qaytish.
// (Parolsiz kirishga ruxsat berilmaydi — admin panel hamma uchun ochiq bo'lib qolmasligi uchun.)
app.post('/api/admin/password/reset', requireAdmin, asyncHandler(async (req, res) => {
    if (!rateLimit('pw:' + (req.ip || 'unknown'), 8, 10 * 60 * 1000)) {
        return res.status(429).json({ error: 'Juda ko\'p urinish. Birozdan so\'ng qayta urinib ko\'ring.' });
    }
    if (!verifyAdminPassword((req.body || {}).currentPassword)) {
        return res.status(401).json({ error: 'Joriy parol noto\'g\'ri' });
    }
    if (!settingsData.adminPasswordHash) {
        return res.status(400).json({ error: 'Panelda o\'rnatilgan parol yo\'q (hozir .env dagi parol ishlatilmoqda)' });
    }
    if (!ADMIN_PASSWORD) {
        return res.status(400).json({ error: '.env da ADMIN_PASSWORD yo\'q — parolni o\'chirsangiz, panelga kira olmay qolasiz. Avval .env ga ADMIN_PASSWORD qo\'shing.' });
    }
    const next = { ...settingsData, adminPasswordHash: null, passwordChangedAt: new Date().toISOString() };
    let persisted = false;
    try { persisted = await storage.saveSettings(next); } catch (e) { console.error(e.message); }
    if (!persisted) return res.status(500).json({ error: 'Saqlab bo\'lmadi' });
    settingsData = next;
    res.json({ success: true, session: createSessionToken(), expires: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() });
}));

// Admin logout
app.post('/api/admin/logout', requireAdmin, (req, res) => {
    // Stateless token: klient tomonida o'chiriladi, serverda saqlash shart emas
    res.json({ success: true });
});

// Check admin session
app.get('/api/admin/check', requireAdmin, (req, res) => {
    // KV faqat production (Vercel) muhitida majburiy. Lokal ishlab chiqishda
    // fayl saqlash yetarli, shuning uchun ogohlantirish ko'rsatilmaydi.
    const kvRequired = !!(process.env.VERCEL || process.env.NODE_ENV === 'production');
    res.json({
        valid: true,
        expires: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        kvEnabled: storage.kvEnabled,
        kvRequired
    });
});

// ============================================
// ADMIN MENU CRUD API
// ============================================

// Get all menu items (admin)
app.get('/api/admin/menu', requireAdmin, (req, res) => {
    res.json(menuData);
});

// Get single item by ID
app.get('/api/admin/menu/item/:id', requireAdmin, (req, res) => {
    const itemId = req.params.id;
    let foundItem = null;
    let foundCategory = null;
    
    for (const category in menuData.items) {
        const item = menuData.items[category].find(i => i.id === itemId);
        if (item) {
            foundItem = item;
            foundCategory = category;
            break;
        }
    }
    
    if (foundItem) {
        res.json({ ...foundItem, category: foundCategory });
    } else {
        res.status(404).json({ error: 'Mahsulot topilmadi' });
    }
});

// Create new menu item
app.post('/api/admin/menu', requireAdmin, asyncHandler(async (req, res) => {
    const { category, title, description, price, priceValue, image, hasSizes, sizes, hasWeight, baseWeight, pricePerGram, minWeight, available } = req.body;
    
    if (!category || !title || !price) {
        return res.status(400).json({ error: 'Kategoriya, nom va narx majburiy' });
    }
    if (parsePrice(price) <= 0) {
        return res.status(400).json({ error: 'Narx noto\'g\'ri' });
    }
    
    if (!menuData.items[category]) {
        return res.status(400).json({ error: 'Noto\'g\'ri kategoriya' });
    }
    
    const newItem = {
        id: `${category}_${Date.now()}`,
        title,
        description: description || '',
        price,
        priceValue: priceValue || parsePrice(price),
        image: image || '',
        hasSizes: hasSizes || false,
        sizes: sizes || {},
        hasWeight: hasWeight || false,
        baseWeight: baseWeight || 1000,
        pricePerGram: pricePerGram || 0,
        minWeight: minWeight || 300,
        available: available !== false
    };
    
    normalizeMenuItem(newItem);
    if (!Array.isArray(menuData.items[category])) menuData.items[category] = [];
    menuData.items[category].push(newItem);
    await storage.saveMenuData(menuData);
    
    console.log(`✅ New item created: ${title} in ${category}`);
    res.json({ success: true, item: newItem });
}));

// Update menu item
app.put('/api/admin/menu/:id', requireAdmin, asyncHandler(async (req, res) => {
    const itemId = req.params.id;
    const updates = req.body;
    
    let foundItem = null;
    let foundCategory = null;
    
    for (const category in menuData.items) {
        const index = menuData.items[category].findIndex(i => i.id === itemId);
        if (index !== -1) {
            foundItem = menuData.items[category][index];
            foundCategory = category;
            break;
        }
    }
    
    if (!foundItem) {
        return res.status(404).json({ error: 'Mahsulot topilmadi' });
    }
    
    if (updates.price !== undefined && parseMenuPrice(updates.price) <= 0) {
        return res.status(400).json({ error: 'Narx noto\'g\'ri' });
    }

    // Update fields
    const allowedFields = ['title', 'description', 'price', 'priceValue', 'image', 'hasSizes', 'sizes', 'hasWeight', 'baseWeight', 'pricePerGram', 'minWeight', 'available'];
    allowedFields.forEach(field => {
        if (updates[field] !== undefined) {
            foundItem[field] = updates[field];
        }
    });
    // Mahsulotni boshqa kategoriyaga ko'chirish
    if (updates.category && updates.category !== foundCategory && menuData.items[updates.category]) {
        const idx = menuData.items[foundCategory].findIndex(i => i.id === itemId);
        menuData.items[foundCategory].splice(idx, 1);
        menuData.items[updates.category].push(foundItem);
    }
    // priceValue, og'irlik narxi va hajm/og'irlik belgilari narx matniga moslanadi
    normalizeMenuItem(foundItem);
    
    await storage.saveMenuData(menuData);
    
    console.log(`✅ Item updated: ${foundItem.title}`);
    res.json({ success: true, item: foundItem });
}));

// Delete menu item
app.delete('/api/admin/menu/:id', requireAdmin, asyncHandler(async (req, res) => {
    const itemId = req.params.id;
    
    for (const category in menuData.items) {
        const index = menuData.items[category].findIndex(i => i.id === itemId);
        if (index !== -1) {
            const deleted = menuData.items[category].splice(index, 1)[0];
            await storage.saveMenuData(menuData);
            console.log(`✅ Item deleted: ${deleted.title}`);
            return res.json({ success: true, deleted: deleted.title });
        }
    }
    
    res.status(404).json({ error: 'Mahsulot topilmadi' });
}));

// ============================================
// ADMIN CATEGORIES API
// ============================================

// Get all categories
app.get('/api/admin/categories', requireAdmin, (req, res) => {
    res.json(menuData.categories || {});
});

// Create new category
app.post('/api/admin/categories', requireAdmin, asyncHandler(async (req, res) => {
    const { id, name, icon } = req.body;
    
    if (!id || !name) {
        return res.status(400).json({ error: 'Kategoriya ID va nomi majburiy' });
    }
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(String(id))) {
        return res.status(400).json({ error: 'Kategoriya ID faqat lotin harflari, raqam, _ va - dan iborat bo\'lishi kerak (maks. 40 ta)' });
    }
    
    if (menuData.categories[id]) {
        return res.status(400).json({ error: 'Bu kategoriya allaqachon mavjud' });
    }
    
    menuData.categories[id] = { name, icon: icon || '🍽️' };
    menuData.items[id] = [];
    await storage.saveMenuData(menuData);
    
    console.log(`✅ Category created: ${name}`);
    res.json({ success: true, category: { id, ...menuData.categories[id] } });
}));

// Update category
app.put('/api/admin/categories/:id', requireAdmin, asyncHandler(async (req, res) => {
    const categoryId = req.params.id;
    const { name, icon } = req.body;
    
    if (!menuData.categories[categoryId]) {
        return res.status(404).json({ error: 'Kategoriya topilmadi' });
    }
    
    if (name) menuData.categories[categoryId].name = name;
    if (icon) menuData.categories[categoryId].icon = icon;
    
    await storage.saveMenuData(menuData);
    res.json({ success: true, category: menuData.categories[categoryId] });
}));

// Delete category
app.delete('/api/admin/categories/:id', requireAdmin, asyncHandler(async (req, res) => {
    const categoryId = req.params.id;
    
    if (!menuData.categories[categoryId]) {
        return res.status(404).json({ error: 'Kategoriya topilmadi' });
    }
    
    delete menuData.categories[categoryId];
    delete menuData.items[categoryId];
    await storage.saveMenuData(menuData);
    
    console.log(`✅ Category deleted: ${categoryId}`);
    res.json({ success: true });
}));

// ============================================
// ADMIN ORDERS API
// ============================================

// Get all orders
app.get('/api/admin/orders', requireAdmin, (req, res) => {
    res.json(ordersData);
});

// Get single order
app.get('/api/admin/orders/:id', requireAdmin, (req, res) => {
    const order = ordersData.find(o => o.id === req.params.id);
    if (order) {
        res.json(order);
    } else {
        res.status(404).json({ error: 'Buyurtma topilmadi' });
    }
});

// Update order status
// Botga yuborilmagan buyurtmani qayta yuborish
app.post('/api/admin/orders/:id/resend', requireAdmin, asyncHandler(async (req, res) => {
    const order = ordersData.find(o => o.id === req.params.id);
    if (!order) return res.status(404).json({ error: 'Buyurtma topilmadi' });
    if (!Array.isArray(order.items) || !order.items.every(i => i && i.unitPrice !== undefined)) {
        return res.status(400).json({ error: 'Eski formatdagi buyurtmani qayta yuborib bo\'lmaydi' });
    }
    if (!order.shortId) order.shortId = String(order.id).slice(-4).toUpperCase();
    const tg = await sendToTelegram(buildOrderMessage(order));
    order.telegramSent = tg.ok;
    order.telegramError = tg.ok ? null : ((tg.hint ? tg.hint + ' | ' : '') + tg.error);
    order.updatedAt = new Date().toISOString();
    try { await storage.saveOrdersData(ordersData); } catch (e) { console.error('Saqlash xatosi:', e.message); }
    res.status(tg.ok ? 200 : 502).json({ success: tg.ok, error: tg.ok ? undefined : tg.error });
}));

app.put('/api/admin/orders/:id', requireAdmin, asyncHandler(async (req, res) => {
    const { status } = req.body;
    const orderIndex = ordersData.findIndex(o => o.id === req.params.id);
    
    if (orderIndex === -1) {
        return res.status(404).json({ error: 'Buyurtma topilmadi' });
    }
    if (status && !['pending', 'processing', 'completed', 'cancelled'].includes(status)) {
        return res.status(400).json({ error: 'Noto\'g\'ri holat' });
    }
    
    const order = ordersData[orderIndex];
    const before = { status: order.status, updatedAt: order.updatedAt };
    // Bekor qilingan buyurtma qayta tiklansa, keshbek yana ushlanadi
    if (before.status === 'cancelled' && status && status !== 'cancelled' && order.cashbackUsed) {
        const got = await cashback.reserve(order.id, order.account, order.cashbackUsed);
        if (got < order.cashbackUsed) {
            await cashback.release(order.id);
            return res.status(409).json({ error: "Mijoz keshbeki yetarli emas, buyurtmani tiklab bo'lmaydi" });
        }
    }
    order.status = status || order.status;
    order.updatedAt = new Date().toISOString();
    try {
        await storage.saveOrdersData(ordersData);
    } catch (e) {
        Object.assign(order, before); // saqlanmadi — holat qaytariladi
        throw e;
    }
    
    if (order.status === 'cancelled' && order.cashbackUsed) await cashback.release(order.id);
    // Ball yozilmasa ham holat saqlangan bo'ladi; "Bajarildi" ni qayta bossa, qayta urinadi
    await cashback.award(order).catch(e => console.error('Ball yozishda xato:', e.message));

    res.json({ success: true, order: ordersData[orderIndex] });
}));

// Delete order
app.delete('/api/admin/orders/:id', requireAdmin, asyncHandler(async (req, res) => {
    const orderIndex = ordersData.findIndex(o => o.id === req.params.id);

    if (orderIndex === -1) {
        return res.status(404).json({ error: 'Buyurtma topilmadi' });
    }

    // Avval nusxa ustida o'zgartirib saqlaymiz: KV yozilmasa, xotiradagi ro'yxat buzilmaydi
    const deleted = ordersData[orderIndex];
    const remaining = ordersData.filter((o, i) => i !== orderIndex);
    await storage.saveOrdersData(remaining);
    ordersData = remaining;
    if (deleted.status !== 'completed' && deleted.cashbackUsed) await cashback.release(deleted.id);

    console.log(`🗑️ Buyurtma o'chirildi: ${deleted.id}`);
    res.json({ success: true, order: deleted });
}));

// ============================================
// TELEGRAM WEBHOOK
// ============================================

// Buyruq → kategoriya(lar). Kategoriyalar menyudan dinamik olinadi
// (ilgari /mains va /deserts bo'sh chiqardi, chunki haqiqiy kategoriyalar mains1/mains2 edi).
function resolveCommandCategories(command) {
    const key = command.replace(/^\//, '').split('@')[0].toLowerCase();
    const cats = Object.keys(menuData.categories || {});
    if (cats.includes(key)) return [key];
    const aliases = {
        salats: ['salads'],
        mains: cats.filter(c => c.startsWith('mains')),
        suyuq: ['mains1'],
        asosiy: ['mains2'],
        ichimliklar: ['drinks']
    };
    const list = (aliases[key] || []).filter(c => cats.includes(c));
    return list.length ? list : null;
}

function buildStartMessage() {
    let text = `🍽️ <b>Restoran Menyu</b>\n\nQuyidagilardan birini tanlang:\n\n`;
    for (const [id, cat] of Object.entries(menuData.categories || {})) {
        text += `/${id} — ${escapeHtml(cat.name)}\n`;
    }
    text += `\n🛒 /order — Buyurtma berish`;
    return text;
}

app.post('/webhook', asyncHandler(async (req, res) => {
    // Ixtiyoriy himoya: setWebhook da secret_token berilgan bo'lsa, tekshiramiz
    if (WEBHOOK_SECRET && req.get('x-telegram-bot-api-secret-token') !== WEBHOOK_SECRET) {
        return res.status(403).send('Forbidden');
    }

    const message = req.body && req.body.message;

    if (!message || !message.text) {
        return res.send('OK');
    }

    const text = message.text.trim();
    const chatId = message.chat.id;
    const userId = message.from.id;

    // Foydalanuvchi ruxsatini tekshirish
    if (!isUserAllowed(userId)) {
        console.log(`❌ Ruxsatsiz foydalanuvchi kirishga urindi: ${userId}`);
        return res.send('OK');
    }

    const command = text.split(/\s+/)[0];
    let response = '';

    if (command === '/start' || command === '/menu' || command.startsWith('/start@') || command.startsWith('/menu@')) {
        response = buildStartMessage();
    } else if (command === '/order' || command.startsWith('/order@')) {
        response = `🛒 <b>Buyurtma berish</b>\n\nBuyurtma berish uchun menyu saytidan foydalaning.\nYoki buyurtmangizni yozib yuboring!\n\nMisol:\n"2 ta jiz, 1 ta cola"`;
    } else if (command.startsWith('/')) {
        const cats = resolveCommandCategories(command);
        if (cats) {
            response = cats.map(createMenuMessage).join('\n');
        } else {
            response = `❌ Noma'lum buyruq.\n\n/menu — Menyuni ko'rish\n/order — Buyurtma berish`;
        }
    } else if (text.length > 5) {
        const from = message.from;
        const who = [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || String(from.id);
        await sendToTelegram(`📝 <b>Xabar</b> (${escapeHtml(who)}):\n${escapeHtml(text)}`);
        response = `✅ Xabaringiz qabul qilindi!\n\nRahmat! 🍴`;
    } else {
        response = `❌ Tushunarsiz xabar.\n\n/menu — Menyuni ko'rish\n/order — Buyurtma berish`;
    }

    await sendToTelegram(response, chatId);
    res.send('OK');
}));

// Offline buyurtma xabar endpointi (eski mijozlar uchun saqlab qolindi)
app.post('/api/notify-offline', async (req, res) => {
    if (!BOT_TOKEN || CHAT_IDS.length === 0) {
        console.warn('⚠️ BOT_TOKEN yoki CHAT_ID o\'rnatilmagan! Offline buyurtma yuborilmadi.');
        return res.status(503).json({
            success: false,
            error: 'Xizmat vaqtincha mavjud emas. Telegram bot konfiguratsiyasi topilmadi.',
            code: 'BOT_NOT_CONFIGURED'
        });
    }
    if (!rateLimit('offline:' + (req.ip || 'unknown'), 10, 60 * 1000)) {
        return res.status(429).json({ success: false, error: 'Juda ko\'p so\'rov' });
    }

    const { product, quantity, price, tableNumber, kabinaNumber, tabchaNumber, divanNumber } = req.body || {};
    if (!product) {
        return res.status(400).json({ success: false, error: 'Mahsulot kiritilmagan' });
    }
    const e = escapeHtml;

    let locationText = '';
    if (divanNumber) locationText = `🛋️ Divan: ${e(divanNumber)}`;
    else if (tabchaNumber) locationText = `🛏️ Tabchan: ${e(tabchaNumber)}`;
    else if (kabinaNumber) locationText = `🚪 Kabina: ${e(kabinaNumber)}`;
    else if (tableNumber) locationText = `🪑 Stol: ${e(tableNumber)}`;

    const message = `📦 <b>YANGI BUYURTMA (OFFLINE)</b>\n\n` +
        `📦 Mahsulot: ${e(product)}\n` +
        `📊 Miqdor: ${e(quantity)}\n` +
        `💰 Narx: ${e(price)}\n` +
        `${locationText ? locationText + '\n' : ''}` +
        `⏰ Vaqt: ${formatTashkentTime()}\n\n` +
        `<i>Al-safar Restoran Menyusi</i>`;

    const tg = await sendToTelegram(message);
    if (tg.ok) {
        console.log('📱 Offline buyurtma xabari yuborildi:', product);
        res.json({ success: true });
    } else {
        res.status(502).json({ success: false, error: tg.error });
    }
});

// ============================================
// STATIK FAYLLAR
// ============================================

// Statik fayllarni serv qilish (API dan KEYIN)
const publicPath = path.join(__dirname, 'public');

// Admin panel, service worker va manifest fayllari uchun keshni o'chirish.
// Aks holda brauzer eski admin.js ni keshdan oladi va o'zgarishlar
// (masalan, o'chirish tugmasi logikasi) ishlamay qoladi.
function setNoCacheHeaders(res, filePath) {
    if (/[\\/](admin|sw|manifest)(\.|$)/.test(filePath)) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
    }
}

const staticOptions = {
    maxAge: 86400000,
    etag: true,
    lastModified: true,
    setHeaders: setNoCacheHeaders
};

// XAVFSIZLIK: faqat public/ papkasi beriladi. Ilgari butun loyiha papkasi
// (express.static(__dirname)) ochiq edi — server.js, data/orders.json (mijoz buyurtmalari),
// loglar va boshqa ichki fayllarni hamma yuklab olishi mumkin edi.
if (fs.existsSync(publicPath)) {
    app.use(express.static(publicPath, staticOptions));
}

// Explicit routes for PWA files (service worker and manifest)
app.get('/sw.js', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Content-Type', 'application/javascript');
    res.sendFile(path.join(publicPath, 'sw.js'));
});
app.get('/manifest.json', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Content-Type', 'application/manifest+json');
    res.sendFile(path.join(publicPath, 'manifest.json'));
});

// Favicon - brauzer har doim /favicon.ico so'raydi. Fayl bo'lmasa ham
// 404 xato chiqarmasligi uchun bo'sh javob (204) qaytaramiz.
app.get('/favicon.ico', (req, res) => {
    res.status(204).end();
});

const cashback = require('./cashback')(app, { requireAdmin, rateLimit, secret: process.env.SESSION_SECRET || BOT_TOKEN });

// Admin panel routes
app.get('/admin', (req, res) => {
    res.sendFile(path.join(publicPath, 'admin.html'));
});

app.get('/admin.html', (req, res) => {
    res.sendFile(path.join(publicPath, 'admin.html'));
});

// index.html uchun alohida yo'l
app.get('/', (req, res) => {
    res.sendFile(path.join(publicPath, 'index.html'));
});

// ============================================
// TELEGRAM BOT FUNKTSIYALARI
// ============================================

// HTML (Telegram parse_mode=HTML) uchun maxsus belgilarni qochirish.
// Ilgari Markdown + noto'g'ri escape ishlatilgan edi: nomda _ * [ ` bo'lsa Telegram
// "can't parse entities" xatosi bilan butun buyurtmani rad etardi.
function escapeHtml(str) {
    if (str === undefined || str === null) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Menyu matnini yaratish (mavjud bo'lmagan mahsulotlar ko'rsatilmaydi)
function createMenuMessage(category) {
    const items = (menuData.items[category] || []).filter(i => i.available !== false);
    const catName = menuData.categories && menuData.categories[category]
        ? menuData.categories[category].name : category;
    let message = `🍽️ <b>${escapeHtml(catName)}</b>\n\n`;

    if (items.length === 0) {
        return message + `Hozircha mahsulot yo'q.\n`;
    }
    items.forEach((item, index) => {
        message += `${index + 1}. <b>${escapeHtml(item.title)}</b>\n`;
        if (item.description) message += `   ${escapeHtml(item.description)}\n`;
        message += `   💰 Narx: ${escapeHtml(item.price)}\n\n`;
    });

    return message;
}

// Narxni "20,000 so'm" formatidan son ga o'tkazish
function parsePrice(priceStr) {
    if (priceStr === undefined || priceStr === null || priceStr === '') return 0;
    if (typeof priceStr === 'number') return Math.round(priceStr) || 0;
    const cleaned = String(priceStr).replace(/[^\d]/g, '');
    return parseInt(cleaned, 10) || 0;
}

// Narxni formatlash: 20000 -> "20,000 so'm" (ICU/til sozlamasiga bog'liq emas)
function formatPrice(amount) {
    return Number(amount || 0).toLocaleString('en-US') + " so'm";
}

// Vercel funksiyasi ~10 soniya bilan cheklangan, shuning uchun u yerda qisqa kutamiz.
// O'z kompyuteringizda (sekin yoki beqaror tarmoq) esa uzoqroq kutib, ko'proq urinamiz.
const ON_VERCEL = !!process.env.VERCEL;
const TELEGRAM_TIMEOUT_MS = Number(process.env.TELEGRAM_TIMEOUT_MS) || (ON_VERCEL ? 6000 : 15000);
const TELEGRAM_ATTEMPTS = ON_VERCEL ? 2 : 3;
// Vercel funksiyasi ~10 soniya bilan cheklangan: barcha urinishlar shu muddatga sig'ishi kerak
const TELEGRAM_TOTAL_MS = ON_VERCEL ? 9000 : 45000;

// Telegram xatosini admin tushunadigan sababga aylantirish
function describeTelegramError(status, desc, code) {
    const d = String(desc || '');
    if (status === 401 || /unauthorized/i.test(d)) return "BOT_TOKEN noto'g'ri. Vercel → Environment Variables → BOT_TOKEN ni BotFather'dagi tokenga almashtirib, Redeploy qiling.";
    if (status === 404) return "BOT_TOKEN noto'g'ri yozilgan (Telegram bunday bot topmadi). Tokenni qayta nusxalang.";
    if (/chat not found/i.test(d)) return "CHAT_ID noto'g'ri yoki bot bu chatda yo'q. Telegramda botga /start yozing va to'g'ri chat ID ni qo'ying.";
    if (/bot was blocked|can't initiate|user is deactivated|forbidden/i.test(d) || status === 403) return "Bot bu chatga yoza olmaydi: botni bloklamagan bo'ling va unga /start yozing (guruh bo'lsa, botni guruhga qo'shing).";
    if (status === 429) return "Telegram so'rovlar limiti: biroz kutib qayta urinib ko'ring.";
    if (/ECONNRESET|ETIMEDOUT|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|timeout|socket hang up|network/i.test(code + ' ' + d)) return "Server Telegram'ga ulana olmadi (tarmoq/timeout). Biroz kutib qayta urinib ko'ring; takrorlansa, Vercel region yoki Node versiyasini tekshiring.";
    return null;
}

function telegramErrorInfo(error) {
    const status = error.response && error.response.status;
    const desc = (error.response && error.response.data && error.response.data.description) || error.message;
    return { status, desc, text: `${status || error.code || 'ERR'}: ${desc}`, hint: describeTelegramError(status, desc, error.code || '') };
}

async function postToTelegram(chatId, text, parseMode, timeoutMs = TELEGRAM_TIMEOUT_MS) {
    const payload = { chat_id: chatId, text };
    if (parseMode) payload.parse_mode = parseMode;
    return axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, payload, { timeout: timeoutMs });
}

// Telegramga xabar yuborish.
// - message: HTML formatida (maxsus belgilar escapeHtml bilan qochirilgan bo'lishi kerak)
// - chatId berilmasa: CHAT_ID dagi barcha chatlarga PARALLEL yuboriladi
// - tarmoq xatosi (ECONNRESET, timeout, 5xx, 429) bo'lsa qayta uriniladi (umumiy muddat doirasida)
// - HTML tahlil xatosi bo'lsa oddiy matn sifatida qayta yuboriladi (buyurtma yo'qolmaydi)
// Qaytaradi: { ok, error, hint }  (kamida bitta chatga yetib borsa ok=true)
async function sendToTelegram(message, chatId = null, opts = {}) {
    if (!BOT_TOKEN) {
        console.error('❌ BOT_TOKEN yo\'q!');
        return { ok: false, error: 'BOT_TOKEN o\'rnatilmagan', hint: 'Vercel → Environment Variables ga BOT_TOKEN qo\'shing va Redeploy qiling.' };
    }
    const targets = chatId ? [chatId] : CHAT_IDS;
    if (targets.length === 0) {
        console.error('❌ CHAT_ID yo\'q!');
        return { ok: false, error: 'CHAT_ID o\'rnatilmagan', hint: 'Vercel → Environment Variables ga CHAT_ID qo\'shing va Redeploy qiling.' };
    }

    const plain = String(message).replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const deadline = Date.now() + (opts.budgetMs || TELEGRAM_TOTAL_MS);
    const leftMs = () => Math.max(1500, Math.min(TELEGRAM_TIMEOUT_MS, deadline - Date.now() - 200));

    const sendOne = async (target) => {
        let last = null;
        for (let attempt = 1; attempt <= TELEGRAM_ATTEMPTS; attempt++) {
            try {
                await postToTelegram(target, message, 'HTML', leftMs());
                return { ok: true };
            } catch (error) {
                last = telegramErrorInfo(error);
                if (last.status === 400 && /parse entities/i.test(last.desc)) {
                    // Formatlash xatosi — oddiy matn sifatida yuboramiz
                    try {
                        await postToTelegram(target, plain, null, leftMs());
                        return { ok: true };
                    } catch (e2) {
                        return { ok: false, info: telegramErrorInfo(e2) };
                    }
                }
                console.error(`❌ Telegram xato (chat ${target}, urinish ${attempt}): ${last.text}`);
                const retryable = !last.status || last.status >= 500 || last.status === 429;
                if (!retryable) break; // 401/403/400(chat not found) — qayta urinish foydasiz
                if (attempt >= TELEGRAM_ATTEMPTS || deadline - Date.now() < 2500) break;
                await new Promise(r => setTimeout(r, 500));
            }
        }
        return { ok: false, info: last };
    };

    const results = await Promise.all(targets.map(sendOne));
    if (results.some(r => r.ok)) return { ok: true };
    const failed = results.find(r => r.info) || {};
    const info = failed.info || { text: 'Noma\'lum xato', hint: null };
    return { ok: false, error: info.text, hint: info.hint, code: info.status ? 'TG_' + info.status : 'TG_NET' };
}

// Foydalanuvchi ruxsatini tekshirish
function isUserAllowed(userId) {
    // Agar ALLOWED_USERS bo'sh bo'lsa, hamma foydalanuvchilarga ruxsat beriladi (developement uchun)
    if (ALLOWED_USERS.length === 0) {
        return true;
    }
    return ALLOWED_USERS.includes(userId.toString());
}

// ============================================
// SERVER ISHGA TUSHIRISH
// ============================================

const PORT = process.env.PORT || 3001; // Default port 3001 to avoid conflict
const HOSTNAME = process.env.HOSTNAME || '0.0.0.0'; // Barcha tarmoqlar uchun

// Local IP ni olish funksiyasi
function getLocalIP() {
    const os = require('os');
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                return iface.address;
            }
        }
    }
    return 'localhost';
}

// Global xato ushlash middleware'i (asyncHandler orqali o'tkazilgan xatolar uchun).
// Admin panelga tushunarli JSON xato qaytaradi (KV yozuv xatosi kabilar).
app.use((err, req, res, next) => {
    console.error('❌ Server xatosi:', err.message);
    if (res.headersSent) {
        return next(err);
    }
    if (err.code === 'KV_WRITE_FAILED') {
        // Saqlanmagan o'zgarishlar xotirada qolib ketmasin — keyingi so'rov KV dan yangisini o'qiydi
        Object.keys(dataFreshAt).forEach(k => { dataFreshAt[k] = 0; });
        return res.status(503).json({ success: false, error: err.message, code: err.code });
    }
    res.status(500).json({ success: false, error: err.message || 'Server xatosi' });
});

// Export the app for Vercel
module.exports = app;

// Only start the server if running directly
if (require.main === module) {
    app.listen(PORT, HOSTNAME, () => {
        console.log('==========================================');
        console.log('🚀 Server ishga tushdi: http://localhost:' + PORT);
        console.log('🌐 Tarmoq uchun: http://' + getLocalIP() + ':' + PORT);
        console.log('🔐 Admin panel: http://localhost:' + PORT + '/admin');
        console.log('📱 Telegram bot ishga tushirilmoqda...');
        console.log('==========================================');

        // Bot ishga tushganligini tekshirish
        if (BOT_TOKEN && CHAT_IDS.length > 0) {
            const checkBot = (attempt = 1) => axios.get(`https://api.telegram.org/bot${BOT_TOKEN}/getMe`, { timeout: 15000 })
                .then(response => {
                    console.log('✅ Bot muvaffaqiyatli ulandi!');
                    console.log('Bot nomi:', response.data.result.first_name);
                    console.log('Bot username:', '@' + response.data.result.username);
                })
                .catch(error => {
                    if (attempt < 2) return checkBot(attempt + 1);
                    console.warn('⚠️ Bot tekshiruvi bajarilmadi (' + error.message + '). Tarmoq sekin bo\'lishi mumkin — buyurtmalar baribir qayta uriniladi.');
                });
            checkBot();

            // Har bir Chat ID ni tekshirish (bot chatni "Start" qilmagan bo'lsa buyurtma bormaydi)
            CHAT_IDS.forEach(id => {
                axios.get(`https://api.telegram.org/bot${BOT_TOKEN}/getChat`, { params: { chat_id: id }, timeout: 15000 })
                    .then(response => {
                        console.log('✅ Chat topildi:', response.data.result.first_name || response.data.result.title);
                    })
                    .catch(error => {
                        console.error(`⚠️ Chat ID ${id} xato yoki bot bu chatda emas (botga /start yozing):`, error.message);
                    });
            });
        }
    });
}
