// Profil harfi va buyurtmada keshbek ishlatish. Yakuniy summani har doim server hisoblaydi.
const Cashback = (() => {
    let me = null, use = false, cartSum = 0, cartGrand = 0;
    const som = n => Number(n).toLocaleString('en-US') + " so'm";
    const token = () => { try { return localStorage.getItem('alsafar-account'); } catch (e) { return null; } };
    const amount = sum => me ? Math.min(me.balance, Math.floor(sum * me.maxShare / 100)) : 0;

    function draw(id, sum) {
        const slot = document.getElementById(id);
        if (!slot) return;
        if (!token()) { slot.innerHTML = '<a class="cb-toggle" href="/keshbek"><span>Keshbek ishlatish uchun akkauntga kiring</span></a>'; return; }
        if (!me) { slot.innerHTML = ''; return; }
        let b = slot.querySelector('button');
        if (!b) {
            slot.innerHTML = '<button type="button" class="cb-toggle" role="switch"><span><b></b><small></small></span><i></i></button>';
            b = slot.firstChild;
            b.onclick = () => {
                use = !use;
                cartOrderClientId = directOrderClientId = null; // tanlov o'zgardi: yangi buyurtma ID
                refreshViews();
            };
        }
        const a = amount(sum);
        b.disabled = !a;
        b.setAttribute('aria-checked', use && a > 0);
        b.querySelector('b').textContent = a ? 'Keshbek ishlatish: ' + som(a) : "Keshbek hali yo'q";
        b.querySelector('small').textContent = 'Balans: ' + som(me.balance) + ". Taomlar summasining " + me.maxShare + '% gacha';
    }
    function refreshViews() {
        draw('cbCart', cartSum);
        const total = document.getElementById('cartTotal');
        if (total) total.textContent = som(cartGrand - (use ? amount(cartSum) : 0));
        const sel = getModalSelection();
        draw('cbModal', sel.error ? 0 : sel.unitPrice * sel.quantity);
    }
    function header() {
        const link = document.getElementById('accountLink');
        if (!link) return;
        const letter = me && me.name ? Array.from(me.name)[0].toLocaleUpperCase('uz') : '';
        link.classList.toggle('is-user', !!letter);
        link.textContent = letter || '👤 Akkaunt';
        link.setAttribute('aria-label', letter ? 'Akkaunt: ' + me.name : 'Akkaunt');
    }
    async function load() {
        const t = token();
        if (!t) me = null;
        else try {
            const r = await fetch('/api/account/me', { headers: { Authorization: 'Bearer ' + t }, cache: 'no-store' });
            if (r.ok) me = await r.json();
            else if (r.status === 401) { me = null; localStorage.removeItem('alsafar-account'); }
        } catch (e) { /* internet yo'q: keyinroq */ }
        header();
        refreshViews();
    }
    window.addEventListener('pageshow', load);
    // Taom oynasi yoki savat bosilganda summani yangilaymiz
    document.addEventListener('click', () => setTimeout(refreshViews, 0));
    document.addEventListener('input', () => setTimeout(refreshViews, 0));
    return {
        on: () => use && !!me,
        cart(sum, grand) { cartSum = sum; cartGrand = grand; refreshViews(); },
        note(data) {
            if (!data || !data.cashbackUsed) return '';
            use = false;
            setTimeout(load, 0);
            return `\n🎁 Keshbek: −${som(data.cashbackUsed)}\n💳 To'lov: ${som(data.finalTotal)}`;
        }
    };
})();
