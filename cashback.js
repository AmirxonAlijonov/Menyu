// Ballar: akkauntdagi mijoz buyurtma beradi → "Bajarildi" bo'lganda summaning 1% i balansga yoziladi.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { normalizePhone } = require('./phone');

const PERCENT = 1; // taomlar summasidan (xizmat haqisiz)
const PREFIX = (process.env.KV_PREFIX !== undefined ? process.env.KV_PREFIX : 'alsafar:') + 'cashback:';
const CLAIMS = PREFIX + 'claims', BAL = PREFIX + 'balance', SPENT = PREFIX + 'spent', USERS = PREFIX + 'users';
const FILE = path.join(__dirname, 'data', 'cashback.json');

const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const kv = url && token ? new (require('@upstash/redis').Redis)({ url, token }) : null;

function readFile() {
    try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return { claims: {}, balance: {}, spent: [] }; throw e; }
}
const writeFile = d => fs.writeFileSync(FILE, JSON.stringify(d, null, 2));

// Bitta buyurtmaga keshbek faqat bir marta (atomar). -1 = allaqachon olingan
async function claim(orderId, phone, amount) {
    if (kv) return Number(await kv.eval(
        "if redis.call('hsetnx',KEYS[1],ARGV[1],ARGV[2])==1 then return redis.call('hincrby',KEYS[2],ARGV[2],ARGV[3]) end return -1",
        [CLAIMS, BAL], [orderId, 'p' + phone, amount]));
    const d = readFile();
    if (d.claims[orderId]) return -1;
    d.claims[orderId] = phone;
    d.balance['p' + phone] = (d.balance['p' + phone] || 0) + amount;
    writeFile(d);
    return d.balance['p' + phone];
}
async function balance(phone) {
    if (kv) return Number(await kv.hget(BAL, 'p' + phone)) || 0;
    return readFile().balance['p' + phone] || 0;
}
const MAX_SHARE = 30; // keshbek taomlar summasining ko'pi bilan 30% ini qoplaydi
const HOLDS = PREFIX + 'holds', NAMES = PREFIX + 'names';

// Buyurtma uchun keshbekni ushlab qolish. Atomar, bitta buyurtmaga bir marta. Ushlangan summa qaytadi
async function reserve(orderId, phone, max) {
    if (kv) return Number(await kv.eval(
        "local h=redis.call('hget',KEYS[2],ARGV[1]) if h then return tonumber(string.match(h,':(%d+)$')) end local a=math.min(tonumber(redis.call('hget',KEYS[1],ARGV[2]) or '0'),tonumber(ARGV[3])) if a<=0 then return 0 end redis.call('hincrby',KEYS[1],ARGV[2],-a) redis.call('hset',KEYS[2],ARGV[1],ARGV[2]..':'..string.format('%d',a)) return a",
        [BAL, HOLDS], [orderId, 'p' + phone, max]));
    const d = readFile();
    d.holds = d.holds || {};
    if (d.holds[orderId]) return d.holds[orderId].amount;
    const amount = Math.min(d.balance['p' + phone] || 0, max);
    if (amount <= 0) return 0;
    d.balance['p' + phone] -= amount;
    d.holds[orderId] = { phone, amount };
    writeFile(d);
    return amount;
}
// Bekor qilingan / yuborilmagan buyurtma: keshbek balansga qaytadi (faqat bir marta)
async function release(orderId) {
    if (kv) return kv.eval(
        "local h=redis.call('hget',KEYS[2],ARGV[1]) if not h then return 0 end local p,a=string.match(h,'^(.-):(%d+)$') redis.call('hdel',KEYS[2],ARGV[1]) redis.call('hincrby',KEYS[1],p,a) return 1",
        [BAL, HOLDS], [orderId]);
    const d = readFile(), h = (d.holds || {})[orderId];
    if (!h) return;
    d.balance['p' + h.phone] = (d.balance['p' + h.phone] || 0) + h.amount;
    delete d.holds[orderId];
    writeFile(d);
}
async function getName(phone) {
    if (kv) return String((await kv.hget(NAMES, 'p' + phone)) || '');
    return (readFile().names || {})['p' + phone] || '';
}
async function setName(phone, name) {
    if (kv) return kv.hset(NAMES, { ['p' + phone]: name });
    const d = readFile();
    d.names = { ...d.names, ['p' + phone]: name };
    writeFile(d);
}
const cleanName = v => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 30);

// -1 = balans yetarli emas
async function spend(phone, amount) {
    const log = JSON.stringify({ phone, amount, at: new Date().toISOString() });
    if (kv) return Number(await kv.eval(
        "if tonumber(redis.call('hget',KEYS[1],ARGV[1]) or '0')>=tonumber(ARGV[2]) then redis.call('lpush',KEYS[2],ARGV[3]) return redis.call('hincrby',KEYS[1],ARGV[1],-tonumber(ARGV[2])) end return -1",
        [BAL, SPENT], ['p' + phone, amount, log]));
    const d = readFile();
    if ((d.balance['p' + phone] || 0) < amount) return -1;
    d.balance['p' + phone] -= amount;
    d.spent.push(JSON.parse(log));
    writeFile(d);
    return d.balance['p' + phone];
}

// Yangi akkaunt: raqam band bo'lsa false
async function createUser(phone, hash) {
    if (kv) return Number(await kv.hsetnx(USERS, 'p' + phone, hash)) === 1;
    const d = readFile();
    d.users = d.users || {};
    if (d.users['p' + phone]) return false;
    d.users['p' + phone] = hash;
    writeFile(d);
    return true;
}
async function getUser(phone) {
    if (kv) return kv.hget(USERS, 'p' + phone);
    return (readFile().users || {})['p' + phone];
}
const hashPassword = (password, salt) => salt + ':' + crypto.scryptSync(password, salt, 32).toString('hex');

module.exports = (app, { requireAdmin, rateLimit, secret }) => {
    const wrap = fn => (req, res) => fn(req, res).catch(e => {
        console.error('Keshbek xatosi:', e.message);
        res.status(500).json({ error: "Server xatosi. Birozdan so'ng urinib ko'ring." });
    });
    const page = name => (req, res) => res.sendFile(path.join(__dirname, 'public', name));
    app.get('/keshbek', page('keshbek.html'));
    app.get('/admin-keshbek', page('admin-keshbek.html'));

    const mac = v => crypto.createHmac('sha256', 'account:' + secret).update(v).digest('base64url');
    const newToken = phone => {
        const body = Buffer.from(JSON.stringify({ phone, exp: Date.now() + 90 * 86400000 })).toString('base64url');
        return body + '.' + mac(body);
    };
    const phoneFrom = req => {
        const [body, sig] = String(req.headers.authorization || '').replace('Bearer ', '').split('.');
        if (!sig || sig !== mac(body)) return null;
        const d = JSON.parse(Buffer.from(body, 'base64url'));
        return d.exp > Date.now() ? d.phone : null;
    };
    // Buyurtma yakunlanganda chaqiriladi; bitta buyurtma uchun faqat bir marta yozadi
    const award = async order => {
        if (order.status !== 'completed' || !order.account) return;
        await claim(order.id, order.account, Math.floor((order.totalAmount - (order.cashbackUsed || 0)) * PERCENT / 100));
    };
    const auth = register => wrap(async (req, res) => {
        const fail = (code, error) => res.status(code).json({ error });
        if (process.env.VERCEL && !kv) return fail(503, 'Keshbek bazasi ulanmagan.');
        const phone = normalizePhone((req.body || {}).phone), password = String((req.body || {}).password || '');
        if (!phone || password.length < 6 || password.length > 72) return fail(400, "Telefon raqami va kamida 6 belgili parol kiriting.");
        if (!rateLimit('account:' + req.ip, 10, 600000) || !rateLimit('account:' + phone, 8, 600000)) return fail(429, "Juda ko'p urinish. 10 daqiqadan so'ng urinib ko'ring.");
        const name = cleanName((req.body || {}).name);
        if (register) {
            if (!name) return fail(400, 'Ismingizni kiriting.');
            if (!await createUser(phone, hashPassword(password, crypto.randomBytes(16).toString('hex')))) return fail(409, 'Bu raqam bilan akkaunt bor. "Kirish" tugmasini bosing.');
        } else {
            const stored = await getUser(phone);
            if (!stored || hashPassword(password, stored.split(':')[0]) !== stored) return fail(401, "Raqam yoki parol noto'g'ri.");
        }
        if (register) await setName(phone, name);
        res.json({ token: newToken(phone) });
    });
    app.post('/api/account/register', auth(true));
    app.post('/api/account/login', auth(false));
    app.get('/api/account/me', wrap(async (req, res) => {
        const phone = phoneFrom(req);
        if (!phone) return res.status(401).json({ error: 'Akkauntga kiring.' });
        res.json({ phone, name: await getName(phone), balance: await balance(phone), maxShare: MAX_SHARE });
    }));
    app.post('/api/account/name', wrap(async (req, res) => {
        const phone = phoneFrom(req), name = cleanName((req.body || {}).name);
        if (!phone) return res.status(401).json({ error: 'Akkauntga kiring.' });
        if (!name) return res.status(400).json({ error: 'Ismingizni kiriting.' });
        await setName(phone, name);
        res.json({ name });
    }));

    app.get('/api/admin/cashback', requireAdmin, wrap(async (req, res) => {
        const phone = normalizePhone(req.query.phone);
        if (!phone) return res.status(400).json({ error: "Telefon raqami noto'g'ri" });
        res.json({ balance: await balance(phone) });
    }));
    app.post('/api/admin/cashback/spend', requireAdmin, wrap(async (req, res) => {
        const phone = normalizePhone(req.body.phone), amount = Number(req.body.amount);
        if (!phone || !Number.isInteger(amount) || amount <= 0) return res.status(400).json({ error: "Raqam yoki summa noto'g'ri" });
        const left = await spend(phone, amount);
        if (left < 0) return res.status(409).json({ error: 'Balans yetarli emas' });
        res.json({ balance: left });
    }));
    const hold = order => reserve(order.id, order.account, Math.floor(order.totalAmount * MAX_SHARE / 100));
    return { award, hold, release, reserve, phoneFromToken: t => phoneFrom({ headers: { authorization: t || '' } }) };
};
