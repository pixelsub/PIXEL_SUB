// Reseller panel: one reseller managing their own hosted shop bot.
(() => {
  const { $, $$, el, money, num, timeAgo, dateTime, toast, modal, closeModal, confirmDialog, spinner } = UI;

  async function api(method, path, body) {
    const opts = { method, headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin' };
    if (body !== undefined) opts.body = JSON.stringify(body);
    const res = await fetch(`/api/reseller${path}`, opts);
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const err = new Error(data?.error || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  let me = null;
  let tab = 'home';

  const view = () => $('#view');
  function mount(node) { view().innerHTML = ''; view().appendChild(node); }
  function card(title, sub, children) {
    return el('div', { class: 'card', style: 'margin-bottom:16px' }, [
      el('div', { class: 'card-head' }, [el('div', {}, [el('h3', { text: title }), sub ? el('div', { class: 'sub', text: sub }) : null])]),
      ...[].concat(children),
    ]);
  }
  function stat(icon, label, value, delta) {
    return el('div', { class: 'stat' }, [
      el('div', { class: 'stat-ico', text: icon }), el('div', { class: 'stat-label', text: label }),
      el('div', { class: 'stat-value', text: value }), delta ? el('div', { class: 'stat-delta up', text: delta }) : null,
    ]);
  }
  // A labelled input/textarea whose value is read back by id.
  function input(id, label, value, { area = false, placeholder = '', full = false, hint = '', type = 'text' } = {}) {
    const box = el(area ? 'textarea' : 'input', { id, placeholder, ...(area ? {} : { type }) });
    box.value = value ?? '';
    return el('label', { class: 'field' + (full ? ' full' : '') }, [el('span', { text: label }), box, hint ? el('div', { class: 'hint', style: 'font-size:12px', text: hint }) : null]);
  }
  const val = (id) => $('#' + id)?.value ?? '';
  function errorCard(e) { return el('div', { class: 'card' }, [el('div', { class: 'empty' }, [el('span', { class: 'em', text: '😕' }), el('div', { text: e.message })])]); }

  // ---------------------------------------------------------------- auth / boot

  function showGate(msg) {
    $('#app').classList.add('hidden');
    $('#gate').classList.remove('hidden');
    if (msg) $('#gate-msg').textContent = msg;
  }

  async function boot() {
    const m = /login=([A-Za-z0-9_-]+)/.exec(location.hash || '');
    if (m) {
      history.replaceState(null, '', location.pathname); // don't keep the one-time token around
      try { await api('POST', '/login', { token: m[1] }); }
      catch (e) { return showGate(e.message); }
    }
    try { await loadMe(); }
    catch (e) { return showGate(e.status === 401 ? null : e.message); }
    $('#gate').classList.add('hidden');
    $('#app').classList.remove('hidden');
    go('home');
  }

  async function loadMe() {
    me = await api('GET', '/me');
    const b = me.bot;
    $('#rp-title').textContent = b.shopName || `@${b.username}`;
    $('#rp-sub').textContent = `@${b.username} · ${b.running ? '🟢 running' : b.isActive ? '🔴 not running — contact the shop admin' : '⏸ switched off by the shop admin'}`;
  }

  function go(t) {
    tab = t;
    $$('#tabs .btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
    ({ home, brand, contact, prices, orders, customers, withdraw, subscription })[t]();
  }

  const fmtDay = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  // One line about the plan, plus a colour: ok | warn | bad.
  function subLine(s) {
    if (s.status === 'closed') return ['bad', `⛔ Your shop is closed for customers — the ${money(s.fee)} monthly fee is unpaid. Pay now to open it again.`];
    if (s.status === 'grace') return ['bad', `⚠️ Payment due: ${money(s.fee)}. Your shop closes for customers on ${fmtDay(s.closesAt)} if it is not paid.`];
    const left = `${s.daysLeft} day${s.daysLeft === 1 ? '' : 's'}`;
    if (s.status === 'free') return [s.daysLeft <= 3 ? 'warn' : 'ok', `🎁 Free period — ${left} left (until ${fmtDay(s.paidUntil)}). After that ${money(s.fee)} per month.`];
    return [s.daysLeft <= 3 ? 'warn' : 'ok', `✅ Paid until ${fmtDay(s.paidUntil)} (${left} left). Next month: ${money(s.fee)}.`];
  }
  function subBanner(s) {
    const [tone, text] = subLine(s);
    const colors = { ok: 'var(--muted)', warn: '#d97706', bad: '#dc2626' };
    const node = el('div', { class: 'card', style: `margin-bottom:16px;cursor:pointer;border-left:4px solid ${colors[tone]}` }, [
      el('div', { style: `font-size:14px;color:${tone === 'ok' ? 'inherit' : colors[tone]}`, text }),
    ]);
    node.addEventListener('click', () => go('subscription'));
    return node;
  }

  // ---------------------------------------------------------------- dashboard

  async function home() {
    mount(spinner());
    try { await loadMe(); } catch (e) { return mount(errorCard(e)); }
    const s = me.stats, b = me.bot;
    const wrap = el('div');
    wrap.appendChild(subBanner(me.subscription));
    wrap.appendChild(el('div', { class: 'grid cols-4' }, [
      stat('💰', 'Balance (withdrawable)', money(b.balance), `${money(b.totalEarned)} earned in total`),
      stat('📅', "Today's profit", money(s.today.profit), `${num(s.today.orders)} orders · ${money(s.today.sales)} sales`),
      stat('🗓️', 'This month', money(s.month.profit), `${num(s.month.orders)} orders · ${money(s.month.sales)} sales`),
      stat('👥', 'Customers', num(s.customers), `${num(s.all.orders)} orders all time`),
    ]));
    wrap.appendChild(el('div', { style: 'height:16px' }));
    wrap.appendChild(card('How it works', null, el('div', { class: 'hint', style: 'font-size:14px;line-height:1.7;color:var(--muted)' }, [
      el('div', { text: '• Your bot sells the shop\'s products with instant delivery. Stock, delivery and payments are handled for you.' }),
      el('div', { text: '• Customers pay the shop. For every delivered order, your profit (your price − your cost) is added to your balance.' }),
      el('div', { text: `• Withdraw from ${money(me.withdraw.min)} to bKash, Nagad or Binance USDT.` }),
      el('div', { text: `• Hosting: first ${me.subscription.freeDays} days free, then ${money(me.subscription.fee)} per month — taken from your profit balance, or your wallet in the bot.` }),
      el('div', { text: '• Set your shop name, logo, welcome text, contact links and prices in the tabs above.' }),
    ])));
    mount(wrap);
  }

  // ---------------------------------------------------------------- branding

  async function brand() {
    mount(spinner());
    let tg = { available: false };
    try { await loadMe(); tg = await api('GET', '/bot-profile'); } catch (e) { return mount(errorCard(e)); }
    const b = me.bot;
    const wrap = el('div');

    // Logo
    const img = el('img', { class: 'rp-logo', alt: 'logo', src: b.logoUrl || '' });
    if (!b.logoUrl) img.style.visibility = 'hidden';
    const file = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', style: 'display:none' });
    file.onchange = async () => {
      const f = file.files[0];
      if (!f) return;
      if (f.size > 500 * 1024) return toast('Image is too large (max 500 KB)', 'bad');
      const dataUrl = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(f); });
      try { await api('POST', '/logo', { dataUrl }); toast('Logo updated'); brand(); }
      catch (e) { toast(e.message, 'bad'); }
    };
    wrap.appendChild(card('Logo', 'Shown as a picture above your welcome message (PNG / JPG / WEBP, max 500 KB). Your bot\'s profile photo is changed in @BotFather → /setuserpic.', [
      el('div', { style: 'display:flex;align-items:center;gap:16px;flex-wrap:wrap' }, [
        img,
        el('button', { class: 'btn btn-primary btn-sm', text: b.logoUrl ? 'Change logo' : 'Upload logo', onclick: () => file.click() }),
        b.logoUrl ? el('button', { class: 'btn btn-ghost btn-sm', text: 'Remove', onclick: async () => { try { await api('DELETE', '/logo'); toast('Logo removed'); brand(); } catch (e) { toast(e.message, 'bad'); } } }) : null,
        file,
      ]),
    ]));

    // Texts
    const fmt = 'Formatting: **bold**, __italic__. Use {shop_name} for your shop name.';
    wrap.appendChild(card('Shop texts', 'Leave a box empty to use the default text.', el('div', { class: 'form-grid' }, [
      input('b-shopName', 'Shop name', b.shopName, { placeholder: 'e.g. Rahim Premium Store' }),
      el('div'),
      input('b-welcome', 'Welcome message (/start)', b.welcomeMessage, { area: true, full: true, hint: fmt, placeholder: '👋 Welcome to **{shop_name}**!\nInstant delivery, best prices.' }),
      input('b-intro', 'Shop page title', b.shopIntro, { area: true, full: true, hint: fmt }),
      input('b-paid', 'Message sent with every delivery', b.paidMessage, { area: true, full: true, hint: fmt, placeholder: '✅ **Payment confirmed!** Your items are below 👇' }),
      input('b-faq', 'FAQ', b.faqText, { area: true, full: true, hint: fmt }),
    ])));

    // Telegram bot profile
    wrap.appendChild(card('Telegram bot profile', tg.available ? 'What people see on your bot\'s profile page.' : 'Your bot is not running, so this can\'t be changed right now.', el('div', { class: 'form-grid' }, [
      input('b-botName', 'Bot name', tg.name || '', { placeholder: 'Shown at the top of the chat' }),
      input('b-botShort', 'Short description', tg.shortDescription || '', { placeholder: 'Shown on the bot profile (max 120)' }),
      input('b-botDesc', 'Description (shown before someone presses Start)', tg.description || '', { area: true, full: true }),
    ])));

    const save = el('button', { class: 'btn btn-primary', text: '💾 Save branding' });
    save.onclick = () => saveBranding(save, tg.available ? {
      botName: val('b-botName'), botShortDescription: val('b-botShort'), botDescription: val('b-botDesc'),
    } : {});
    wrap.appendChild(el('div', { class: 'rp-sticky' }, [save]));
    const premium = el('input', { type: 'checkbox' });
    premium.checked = Boolean(me.bot.premiumEmoji);
    premium.onchange = async () => { await saveBranding(premium, { premiumEmoji: premium.checked }); premium.checked = Boolean(me.bot.premiumEmoji); };
    wrap.appendChild(card('Emoji on buttons', 'Turn on only if your own Telegram account (the owner of this bot) has Telegram Premium. Otherwise the buttons show no emoji at all. Off = normal emoji.', [
      el('label', { class: 'switch' }, [premium, el('span', { class: 'track' }), el('span', { text: 'Premium emoji on buttons' })]),
    ]));
    mount(wrap);
  }

  // Branding and Contact share one save endpoint, so each sends everything.
  function brandingPayload() {
    const b = me.bot;
    const pick = (id, cur) => ($('#' + id) ? val(id) : cur);
    return {
      shopName: pick('b-shopName', b.shopName),
      welcomeMessage: pick('b-welcome', b.welcomeMessage),
      shopIntro: pick('b-intro', b.shopIntro),
      paidMessage: pick('b-paid', b.paidMessage),
      faqText: pick('b-faq', b.faqText),
      supportText: pick('c-supportText', b.supportText),
      supportUsername: pick('c-support', b.supportUsername),
      channelUrl: pick('c-channel', b.channelUrl),
      websiteUrl: pick('c-website', b.websiteUrl),
      extraContact: pick('c-extra', b.extraContact),
    };
  }

  async function saveBranding(btn, extra = {}) {
    btn.disabled = true;
    try {
      const r = await api('PUT', '/branding', { ...brandingPayload(), ...extra });
      me.bot = r.bot;
      toast('Saved — your bot uses it right away');
      for (const w of r.warnings || []) toast(w, 'bad');
    } catch (e) { toast(e.message, 'bad'); }
    btn.disabled = false;
  }

  // ---------------------------------------------------------------- contact

  async function contact() {
    mount(spinner());
    try { await loadMe(); } catch (e) { return mount(errorCard(e)); }
    const b = me.bot;
    const wrap = el('div');
    wrap.appendChild(card('Contact information', 'Shown as buttons in your bot (main menu and Support).', el('div', { class: 'form-grid' }, [
      input('c-support', 'Support Telegram username', b.supportUsername, { placeholder: '@yoursupport' }),
      input('c-extra', 'WhatsApp number or another contact link', b.extraContact, { placeholder: '+8801XXXXXXXXX or https://…' }),
      input('c-channel', 'Telegram channel link', b.channelUrl, { placeholder: 'https://t.me/yourchannel' }),
      input('c-website', 'Website link', b.websiteUrl, { placeholder: 'https://…' }),
      input('c-supportText', 'Support page text', b.supportText, { area: true, full: true, hint: 'Formatting: **bold**, __italic__.', placeholder: '💬 Need help? Message us any time.' }),
    ])));
    const save = el('button', { class: 'btn btn-primary', text: '💾 Save contact info' });
    save.onclick = () => saveBranding(save);
    wrap.appendChild(el('div', { class: 'rp-sticky' }, [save]));
    mount(wrap);
  }

  // ---------------------------------------------------------------- prices

  async function prices() {
    mount(spinner());
    let d;
    try { d = await api('GET', '/products'); } catch (e) { return mount(errorCard(e)); }
    const wrap = el('div');
    const markup = el('input', { type: 'number', min: '0', max: '300', step: '0.5', style: 'max-width:140px' });
    markup.value = d.markupPct;
    const hidden = new Set(d.products.filter((p) => p.hidden).map((p) => p.id));

    const tb = el('tbody');
    const rows = [];
    function priceRows() {
      const pct = Math.max(0, Number(markup.value) || 0);
      for (const r of rows) {
        const price = Math.round(r.p.shopPrice * (1 + pct / 100) * 100) / 100;
        r.price.textContent = money(price);
        r.profit.textContent = money(Math.max(0, price - r.p.yourCost));
      }
    }
    for (const p of d.products) {
      const cb = el('input', { type: 'checkbox' });
      cb.checked = !hidden.has(p.id);
      cb.onchange = () => { if (cb.checked) hidden.delete(p.id); else hidden.add(p.id); };
      const price = el('td', { class: 't-strong' });
      const profit = el('td', { class: 't-strong', style: 'color:var(--good)' });
      rows.push({ p, price, profit });
      tb.appendChild(el('tr', {}, [
        el('td', {}, [el('label', { class: 'switch' }, [cb, el('span', { class: 'track' })])]),
        el('td', { text: `${p.emoji || ''} ${p.name}` }),
        el('td', { text: p.stock === null ? '♾️' : num(p.stock) }),
        el('td', { class: 't-muted', text: money(p.yourCost) }),
        price, profit,
      ]));
    }
    markup.oninput = priceRows;
    priceRows();

    wrap.appendChild(card('Your prices', 'Your price = shop price + your markup. Your profit per item = your price − your cost.', [
      el('label', { class: 'field', style: 'max-width:320px;margin-bottom:14px' }, [el('span', { text: 'Markup on every product (%)' }), markup]),
      el('div', { class: 'table-wrap' }, [el('table', {}, [
        el('thead', {}, [el('tr', {}, ['Show', 'Product', 'Stock', 'Your cost', 'Your price', 'Your profit'].map((t) => el('th', { text: t })))]),
        tb,
      ])]),
    ]));
    const save = el('button', { class: 'btn btn-primary', text: '💾 Save prices' });
    save.onclick = async () => {
      save.disabled = true;
      try { await api('PUT', '/pricing', { markupPct: Number(markup.value) || 0, hiddenProducts: [...hidden] }); toast('Prices saved — live in your bot now'); }
      catch (e) { toast(e.message, 'bad'); }
      save.disabled = false;
    };
    wrap.appendChild(el('div', { class: 'rp-sticky' }, [save]));
    mount(wrap);
  }

  // ---------------------------------------------------------------- orders / customers

  function pager(d, goPage) {
    if (d.pages <= 1) return el('div');
    return el('div', { class: 'pager' }, [
      el('button', { class: 'btn btn-sm', text: '‹ Prev', disabled: d.page <= 1, onclick: () => goPage(d.page - 1) }),
      el('span', { text: `Page ${d.page} of ${d.pages} · ${num(d.total)} total` }),
      el('button', { class: 'btn btn-sm', text: 'Next ›', disabled: d.page >= d.pages, onclick: () => goPage(d.page + 1) }),
    ]);
  }

  async function orders(page = 1) {
    mount(spinner());
    let d;
    try { d = await api('GET', `/orders?page=${page}`); } catch (e) { return mount(errorCard(e)); }
    if (!d.orders.length) return mount(card('Orders', null, el('div', { class: 'empty' }, [el('span', { class: 'em', text: '🧾' }), el('div', { text: 'No orders yet. Share your bot link to start selling!' })])));
    const tb = el('tbody');
    for (const o of d.orders) {
      tb.appendChild(el('tr', {}, [
        el('td', { class: 'mono', text: o.publicId }), el('td', { text: o.customer }), el('td', { text: o.items }),
        el('td', {}, [el('span', { class: `badge ${o.status}`, text: o.status })]),
        el('td', { text: money(o.amount) }), el('td', { class: 't-strong', style: 'color:var(--good)', text: money(o.profit) }),
        el('td', { class: 't-muted', text: dateTime(o.createdAt) }),
      ]));
    }
    mount(card('Orders', 'Paid orders placed in your bot', [
      el('div', { class: 'table-wrap' }, [el('table', {}, [el('thead', {}, [el('tr', {}, ['Order', 'Customer', 'Items', 'Status', 'Amount', 'Your profit', 'Time'].map((t) => el('th', { text: t })))]), tb])]),
      pager(d, orders),
    ]));
  }

  let customerQuery = '';
  async function customers(page = 1) {
    mount(spinner());
    let d;
    try { d = await api('GET', `/customers?page=${page}${customerQuery ? `&q=${encodeURIComponent(customerQuery)}` : ''}`); } catch (e) { return mount(errorCard(e)); }

    const search = el('input', { type: 'search', placeholder: 'Search name, @username or Telegram ID', style: 'max-width:340px' });
    search.value = customerQuery;
    search.addEventListener('keydown', (e) => { if (e.key === 'Enter') { customerQuery = search.value.trim(); customers(1); } });
    const searchRow = el('div', { style: 'display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap' }, [
      search,
      el('button', { class: 'btn btn-sm', text: 'Search', onclick: () => { customerQuery = search.value.trim(); customers(1); } }),
      customerQuery ? el('button', { class: 'btn btn-sm btn-ghost', text: 'Clear', onclick: () => { customerQuery = ''; customers(1); } }) : null,
    ]);

    if (!d.customers.length) {
      return mount(card('Customers', null, [searchRow, el('div', { class: 'empty' }, [el('span', { class: 'em', text: '👥' }), el('div', { text: customerQuery ? 'No customer matches that search.' : 'Nobody has used your bot yet.' })])]));
    }
    const tb = el('tbody');
    for (const c of d.customers) {
      tb.appendChild(el('tr', { style: 'cursor:pointer', onclick: () => customerDetail(c.id) }, [
        el('td', {}, [el('div', { class: 't-strong', text: c.name }), el('div', { class: 't-muted', style: 'font-size:12px', text: [c.username ? '@' + c.username : null, c.telegramId].filter(Boolean).join(' · ') })]),
        el('td', { class: 't-strong', text: money(c.balance) }),
        el('td', { text: num(c.orders) }), el('td', { text: money(c.spent) }),
        el('td', { style: 'color:var(--good)', text: money(c.profit) }),
        el('td', { class: 't-muted', text: c.lastOrderAt ? timeAgo(c.lastOrderAt) : '—' }),
        el('td', { class: 't-muted', text: timeAgo(c.lastSeenAt) }),
        el('td', {}, [el('span', { class: 'hint', text: '›' })]),
      ]));
    }
    mount(card('Customers', `${num(d.total)} people have used your bot · tap a customer for details`, [
      searchRow,
      el('div', { class: 'table-wrap' }, [el('table', {}, [el('thead', {}, [el('tr', {}, ['Customer', 'Balance', 'Orders', 'Spent', 'Your profit', 'Last order', 'Last seen', ''].map((t) => el('th', { text: t })))]), tb])]),
      pager(d, customers),
    ]));
  }

  async function customerDetail(id) {
    modal({ title: 'Customer', body: el('div', {}, [spinner()]), wide: true });
    let d;
    try { d = await api('GET', `/customers/${id}`); } catch (e) { closeModal(); return toast(e.message, 'bad'); }
    const c = d.customer;
    const body = el('div');
    body.appendChild(el('div', { class: 'grid cols-4' }, [
      stat('💳', 'Balance', money(c.balance), `${num(c.topups)} top-ups · ${money(c.toppedUp)}`),
      stat('🧾', 'Orders', num(c.orders), 'delivered'),
      stat('💵', 'Spent', money(c.spent), 'in your bot'),
      stat('💰', 'Your profit', money(c.profit), 'from this customer'),
    ]));
    body.appendChild(el('div', { class: 'kv', style: 'margin-top:16px' }, [
      el('div', { class: 'k', text: 'Name' }), el('div', { class: 'v', text: c.name }),
      el('div', { class: 'k', text: 'Username' }), el('div', { class: 'v' }, [c.username ? el('a', { href: `https://t.me/${c.username}`, target: '_blank', text: '@' + c.username }) : el('span', { text: '—' })]),
      el('div', { class: 'k', text: 'Telegram ID' }), el('div', { class: 'v mono', text: c.telegramId || '—' }),
      el('div', { class: 'k', text: 'First seen' }), el('div', { class: 'v', text: dateTime(c.firstSeenAt) }),
      el('div', { class: 'k', text: 'Last seen' }), el('div', { class: 'v', text: `${dateTime(c.lastSeenAt)} (${timeAgo(c.lastSeenAt)})` }),
    ]));
    body.appendChild(el('h3', { text: 'Recent orders', style: 'margin:18px 0 8px' }));
    if (!d.orders.length) body.appendChild(el('div', { class: 'hint', text: 'No orders yet.' }));
    else {
      const tb = el('tbody');
      for (const o of d.orders) {
        tb.appendChild(el('tr', {}, [
          el('td', { class: 'mono', text: o.publicId }), el('td', { text: o.items }),
          el('td', {}, [el('span', { class: `badge ${o.status}`, text: o.status })]),
          el('td', { text: o.method === 'BALANCE' ? 'Balance' : o.method }),
          el('td', { text: money(o.amount) }),
          el('td', { style: 'color:var(--good)', text: o.kind === 'TOPUP' ? '—' : money(o.profit) }),
          el('td', { class: 't-muted', text: dateTime(o.createdAt) }),
        ]));
      }
      body.appendChild(el('div', { class: 'table-wrap' }, [el('table', {}, [el('thead', {}, [el('tr', {}, ['Order', 'Items', 'Status', 'Paid with', 'Amount', 'Your profit', 'Time'].map((t) => el('th', { text: t })))]), tb])]));
    }
    modal({ title: c.name, subtitle: 'Customer of your bot', body, wide: true });
  }

  // ---------------------------------------------------------------- withdraw

  async function withdraw() {
    mount(spinner());
    try { await loadMe(); } catch (e) { return mount(errorCard(e)); }
    const b = me.bot;
    const wrap = el('div');
    const method = el('select', { id: 'w-method' }, me.withdraw.methods.map((m) => el('option', { value: m, text: m })));
    const pending = me.withdrawals.some((w) => w.status === 'PENDING');
    const form = el('div', { class: 'form-grid' }, [
      input('w-amount', `Amount (min ${money(me.withdraw.min)})`, b.balance >= me.withdraw.min ? String(b.balance) : '', { type: 'number' }),
      el('label', { class: 'field' }, [el('span', { text: 'Method' }), method]),
      input('w-account', 'Pay to (bKash / Nagad number or Binance Pay ID)', '', { full: true, placeholder: '01XXXXXXXXX' }),
    ]);
    const btn = el('button', { class: 'btn btn-primary', text: 'Request withdrawal', disabled: pending || b.balance < me.withdraw.min });
    btn.onclick = async () => {
      const amount = Number(val('w-amount'));
      const ok = await confirmDialog({ title: 'Request withdrawal?', message: `${money(amount)} via ${method.value} to ${val('w-account')}. The shop admin sends it and you get a message in your bot.`, confirmText: 'Request' });
      if (!ok) return;
      btn.disabled = true;
      try { await api('POST', '/withdraw', { amount, method: method.value, account: val('w-account') }); toast('Withdrawal requested'); withdraw(); }
      catch (e) { toast(e.message, 'bad'); btn.disabled = false; }
    };
    wrap.appendChild(card(`Balance: ${money(b.balance)}`, pending ? 'You have a withdrawal waiting — you can request another once it is processed.' : 'Request your profit. The shop admin pays it out manually.', [form, el('div', { style: 'margin-top:14px' }, [btn])]));

    if (me.withdrawals.length) {
      const tb = el('tbody');
      for (const w of me.withdrawals) {
        const cls = w.status === 'PAID' ? 'DELIVERED' : w.status === 'REJECTED' ? 'FAILED' : 'PENDING';
        tb.appendChild(el('tr', {}, [
          el('td', { class: 't-strong', text: money(w.amount) }), el('td', { text: `${w.method} · ${w.account}` }),
          el('td', {}, [el('span', { class: `badge ${cls}`, text: w.status })]), el('td', { class: 't-muted', text: w.note || '' }),
          el('td', { class: 't-muted', text: dateTime(w.createdAt) }),
        ]));
      }
      wrap.appendChild(card('Withdrawal history', null, el('div', { class: 'table-wrap' }, [el('table', {}, [el('thead', {}, [el('tr', {}, ['Amount', 'To', 'Status', 'Note', 'Requested'].map((t) => el('th', { text: t })))]), tb])])));
    }
    mount(wrap);
  }

  // ---------------------------------------------------------------- subscription

  async function subscription() {
    mount(spinner());
    try { await loadMe(); } catch (e) { return mount(errorCard(e)); }
    const s = me.subscription, b = me.bot;
    const wrap = el('div');
    wrap.appendChild(subBanner(s));
    const statusText = { free: '🎁 Free period', active: '✅ Active', grace: '⚠️ Payment due', closed: '⛔ Closed' }[s.status];
    wrap.appendChild(el('div', { class: 'grid cols-4' }, [
      stat('📌', 'Status', statusText),
      stat('📆', 'Paid until', fmtDay(s.paidUntil), s.daysLeft >= 0 ? `${s.daysLeft} days left` : `${-s.daysLeft} days overdue`),
      stat('💵', 'Monthly fee', money(s.fee), `every ${s.periodDays} days`),
      stat('👛', 'Can pay from', money(b.balance + s.walletBalance), `profit ${money(b.balance)} · wallet ${money(s.walletBalance)}`),
    ]));
    wrap.appendChild(el('div', { style: 'height:16px' }));

    const enough = b.balance >= s.fee || s.walletBalance >= s.fee;
    const btn = el('button', { class: 'btn btn-primary', text: `Pay ${money(s.fee)} now (+${s.periodDays} days)`, disabled: !enough });
    btn.onclick = async () => {
      const from = b.balance >= s.fee ? 'your profit balance' : 'your wallet';
      const ok = await confirmDialog({ title: `Pay ${money(s.fee)}?`, message: `${money(s.fee)} will be taken from ${from}. Your shop is then paid for ${s.periodDays} more days.`, confirmText: 'Pay' });
      if (!ok) return;
      btn.disabled = true;
      try { const r = await api('POST', '/subscription/pay'); toast(`Paid — your shop runs until ${fmtDay(r.paidUntil)}`); subscription(); }
      catch (e) { toast(e.message, 'bad'); btn.disabled = false; }
    };
    wrap.appendChild(card('Pay for your shop', null, [
      el('div', { class: 'hint', style: 'font-size:14px;line-height:1.7;color:var(--muted)' }, [
        el('div', { text: `• The fee is paid automatically on the renewal day from your profit balance — or, if that is short, from your wallet in the bot.` }),
        el('div', { text: '• Not enough? Open your bot → Balance → Top Up, add funds, then press Pay now.' }),
        el('div', { text: `• If it stays unpaid for ${s.graceDays} days, your bot tells customers the shop is closed. It opens again as soon as you pay.` }),
        el('div', { text: '• Paying early adds the days on top of your current period — you lose nothing.' }),
      ]),
      el('div', { style: 'margin-top:14px' }, [btn, enough ? null : el('div', { class: 't-muted', style: 'margin-top:8px;font-size:13px', text: `You need ${money(s.fee)} in your profit balance or your wallet.` })]),
    ]));

    if (s.payments.length) {
      const tb = el('tbody');
      const srcText = { profit: 'Profit balance', wallet: 'Wallet', admin: 'Gift from the shop' };
      for (const p of s.payments) {
        tb.appendChild(el('tr', {}, [
          el('td', { class: 't-strong', text: p.source === 'admin' ? 'Free' : money(p.amount) }),
          el('td', { text: srcText[p.source] || p.source }),
          el('td', { text: `${fmtDay(p.periodStart)} → ${fmtDay(p.periodEnd)}` }),
          el('td', { class: 't-muted', text: dateTime(p.createdAt) }),
        ]));
      }
      wrap.appendChild(card('Payment history', null, el('div', { class: 'table-wrap' }, [el('table', {}, [el('thead', {}, [el('tr', {}, ['Amount', 'Paid from', 'Period', 'Date'].map((t) => el('th', { text: t })))]), tb])])));
    }
    mount(wrap);
  }

  // ---------------------------------------------------------------- wiring

  $$('#tabs .btn').forEach((b) => b.addEventListener('click', () => go(b.dataset.tab)));
  $('#rp-logout').addEventListener('click', async () => { try { await api('POST', '/logout'); } catch {} showGate('You are logged out. Send /panel to your bot to log in again.'); });
  boot();
})();
