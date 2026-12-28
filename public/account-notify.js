// Balans oshganda mijozga bildirishnoma ko'rsatadi
(() => {
    async function check() {
        try {
            const token = localStorage.getItem('alsafar-account');
            if (!token || document.hidden) return;
            const r = await fetch('/api/account/me', { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
            if (!r.ok) return;
            const { phone, balance } = await r.json();
            const key = 'alsafar-balance-' + phone, before = Number(localStorage.getItem(key)) || 0;
            localStorage.setItem(key, balance);
            if (balance <= before) return;
            const box = document.createElement('div');
            box.textContent = 'Sizga ' + (balance - before).toLocaleString() + ' ball tushdi. Jami: ' + balance.toLocaleString() + ' ball. ✕';
            box.style.cssText = 'position:fixed;left:12px;right:12px;bottom:calc(16px + env(safe-area-inset-bottom,0px));z-index:10000;padding:16px;border-radius:12px;background:#176b35;color:#fff;font:600 16px sans-serif;text-align:center';
            box.onclick = () => box.remove();
            document.body.appendChild(box);
        } catch (e) { /* keyingi safar tekshiriladi */ }
    }
    check();
    setInterval(check, 30000);
    document.addEventListener('visibilitychange', check);
})();
