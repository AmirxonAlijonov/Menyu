/**
 * Telegram botning buyruqlari (/menu, /salads ...) ishlashi uchun webhook o'rnatadi.
 * Buyurtmalar webhooksiz ham botga boradi — bu faqat bot buyruqlari uchun.
 *
 * Ishlatish:  npm run webhook -- https://sizning-sayt.vercel.app
 * (.env da BOT_TOKEN, ixtiyoriy WEBHOOK_SECRET bo'lishi kerak)
 */
require('dotenv').config();
const axios = require('axios');

const token = (process.env.BOT_TOKEN || '').trim();
const base = (process.argv[2] || '').replace(/\/+$/, '');
if (!token) { console.error('❌ .env da BOT_TOKEN yo\'q'); process.exit(1); }
if (!/^https:\/\//.test(base)) { console.error('❌ HTTPS manzil kerak. Masalan: npm run webhook -- https://sayt.vercel.app'); process.exit(1); }

const payload = { url: base + '/webhook', allowed_updates: ['message'] };
if (process.env.WEBHOOK_SECRET) payload.secret_token = process.env.WEBHOOK_SECRET;

axios.post(`https://api.telegram.org/bot${token}/setWebhook`, payload, { timeout: 15000 })
    .then(r => console.log('✅ Webhook o\'rnatildi:', payload.url, r.data.description || ''))
    .catch(e => { console.error('❌ Xato:', (e.response && e.response.data && e.response.data.description) || e.message); process.exit(1); });
