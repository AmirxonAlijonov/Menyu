'use strict';
// SMS yuborish (Eskiz.uz orqali). Sozlanmagan bo'lsa SMS yuborilmaydi, buyurtma esa odatdagidek ishlaydi.
//
// Kerakli Environment Variables (Vercel → Settings → Environment Variables):
//   ESKIZ_EMAIL     — Eskiz.uz kabinetidagi email
//   ESKIZ_PASSWORD  — Eskiz.uz parol (yoki "secret key")
//   ESKIZ_FROM      — (ixtiyoriy) jo'natuvchi nomi/raqami, standart: 4546
//   SMS_TEXT        — (ixtiyoriy) SMS matni. Eskiz'da matn shabloni moderatsiyadan o'tgan bo'lishi shart!
//   ESKIZ_BASE_URL  — (ixtiyoriy) standart: https://notify.eskiz.uz/api
const axios = require('axios');

const DEFAULT_TEXT = "Al-safar Restoran: buyurtmangizni olib ketish yodingizdan chiqmasin! " +
    "Buyurtmani olishga kelganingizda telefon raqamingizni ayting.";

function getText() {
    const t = String(process.env.SMS_TEXT || '').trim();
    return t || DEFAULT_TEXT;
}

// O'zbekiston raqamini 998XXXXXXXXX ko'rinishiga keltiradi (noto'g'ri bo'lsa null)
function normalizePhone(raw) {
    let d = String(raw === undefined || raw === null ? '' : raw).replace(/\D/g, '');
    if (d.length === 9) d = '998' + d;
    return /^998\d{9}$/.test(d) ? d : null;
}

// 998901234567 -> +998 90 123 45 67
function formatPhone(p) {
    const d = String(p || '');
    if (!/^998\d{9}$/.test(d)) return d;
    return `+998 ${d.slice(3, 5)} ${d.slice(5, 8)} ${d.slice(8, 10)} ${d.slice(10, 12)}`;
}

// Jurnalda to'liq raqamni ko'rsatmaymiz
function maskPhone(p) {
    const d = String(p || '');
    return d.length >= 7 ? d.slice(0, 5) + '****' + d.slice(-2) : '***';
}

function isConfigured() {
    return !!(process.env.ESKIZ_EMAIL && process.env.ESKIZ_PASSWORD);
}

const baseUrl = () => String(process.env.ESKIZ_BASE_URL || 'https://notify.eskiz.uz/api').replace(/\/+$/, '');
let tokenCache = { token: null, exp: 0 };

async function login(timeoutMs) {
    const body = new URLSearchParams({ email: process.env.ESKIZ_EMAIL, password: process.env.ESKIZ_PASSWORD });
    const r = await axios.post(`${baseUrl()}/auth/login`, body, { timeout: timeoutMs });
    const token = r.data && r.data.data && r.data.data.token;
    if (!token) throw new Error('Eskiz token bermadi');
    tokenCache = { token, exp: Date.now() + 20 * 24 * 3600 * 1000 };
    return token;
}

function errText(e) {
    const d = e && e.response && e.response.data;
    const msg = (d && (d.message || d.error || (typeof d === 'string' ? d : ''))) || (e && e.message) || 'noma\'lum xato';
    const status = e && e.response && e.response.status;
    return `${status ? status + ': ' : ''}${String(msg).slice(0, 160)}`;
}

// Bitta SMS yuboradi. Hech qachon exception tashlamaydi: { ok, id?, error?, skipped? }
async function sendSms(phone, text, opts = {}) {
    const mobile = normalizePhone(phone);
    if (!mobile) return { ok: false, error: "Telefon raqami noto'g'ri" };
    if (!isConfigured()) return { ok: false, skipped: true, error: 'SMS xizmati sozlanmagan (ESKIZ_EMAIL / ESKIZ_PASSWORD yo\'q)' };

    const timeoutMs = Math.max(800, opts.timeoutMs || 5000);
    const deadline = Date.now() + timeoutMs;
    const left = () => Math.max(500, deadline - Date.now());
    try {
        let token = (tokenCache.token && Date.now() < tokenCache.exp) ? tokenCache.token : await login(left());
        const send = (tk) => axios.post(`${baseUrl()}/message/sms/send`,
            new URLSearchParams({ mobile_phone: mobile, message: text, from: process.env.ESKIZ_FROM || '4546' }),
            { timeout: left(), headers: { Authorization: `Bearer ${tk}` } });
        let r;
        try {
            r = await send(token);
        } catch (e) {
            if (e.response && e.response.status === 401) { token = await login(left()); r = await send(token); }
            else throw e;
        }
        const id = r.data && (r.data.id || (r.data.data && r.data.data.id)) || null;
        console.log(`📩 SMS yuborildi (${maskPhone(mobile)})`);
        return { ok: true, id };
    } catch (e) {
        const error = errText(e);
        console.error(`❌ SMS yuborilmadi (${maskPhone(mobile)}): ${error}`);
        return { ok: false, error };
    }
}

// "Buyurtmani olib ketishni unutmang" eslatmasi
function sendReminder(phone, opts = {}) {
    return sendSms(phone, getText(), opts);
}

module.exports = { normalizePhone, formatPhone, maskPhone, isConfigured, sendSms, sendReminder, getText, DEFAULT_TEXT };
