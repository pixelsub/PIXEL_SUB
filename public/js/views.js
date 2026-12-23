// Page renderers for the admin SPA.
const Views = (() => {
  const { $, el, esc, money, num, timeAgo, dateTime, toast, modal, closeModal, confirmDialog, copy, spinner } = UI;
  let chart = null;

  function mount(node) {
    const view = $('#view');
    view.innerHTML = '';
    view.appendChild(node);
  }
  function loading() { mount(spinner()); }

  function statTile({ icon, label, value, delta, tint }) {
    return el('div', { class: 'stat', style: tint ? `--tint:${tint}` : '' }, [
      el('div', { class: 'stat-ico', text: icon }),
      el('div', { class: 'stat-label', text: label }),
      el('div', { class: 'stat-value', text: value }),
      delta ? el('div', { class: 'stat-delta up', html: delta }) : null,
    ]);
  }

  function badge(status) { return el('span', { class: `badge ${status}`, text: status }); }

  // ============================ DASHBOARD ============================
  async function dashboard() {
    loading();
    let d;
    try { d = await API.dashboard(); } catch (e) { return mount(errorBox(e)); }
    const s = d.stats;

    const wrap = el('div');
    const stats = el('div', { class: 'grid cols-4' }, [
      statTile({ icon: '💰', label: 'Total Revenue', value: money(s.revenue), delta: `+${money(s.revenueToday)} today`, tint: 'linear-gradient(135deg,#6c5cff,#a855f7)' }),
      statTile({ icon: '🧾', label: 'Orders', value: num(s.totalOrders), delta: `${s.deliveredOrders} delivered`, tint: 'linear-gradient(135deg,#22d3ee,#6c5cff)' }),
      statTile({ icon: '⏳', label: 'Pending Payments', value: num(s.pendingOrders), delta: 'auto-detected', tint: 'linear-gradient(135deg,#ffb020,#ff5c7a)' }),
      statTile({ icon: '👥', label: 'Customers', value: num(s.totalUsers), delta: `+${num(s.newUsersToday)} today`, tint: 'linear-gradient(135deg,#37d399,#22d3ee)' }),
    ]);
    wrap.appendChild(stats);

    // Today (Bangladesh day, resets at 12:00 AM Asia/Dhaka) — product sales only.
    const t = s.today || {};
    const todayDate = t.date ? new Date(t.date + 'T00:00:00Z').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '';
    wrap.appendChild(el('div', { class: 'card-head', style: 'margin:22px 0 10px' }, [
      el('h3', { text: '📅 Today' }),
      el('div', { class: 'sub', text: `${todayDate} · Bangladesh time · resets at 12:00 AM` }),
    ]));
    wrap.appendChild(el('div', { class: 'grid cols-4' }, [
      statTile({ icon: (t.profit || 0) >= 0 ? '💹' : '📉', label: "Today's Profit", value: money(t.profit || 0), delta: `${t.margin || 0}% margin`, tint: 'linear-gradient(135deg,#37d399,#22d3ee)' }),
      statTile({ icon: '🛒', label: "Today's Sales", value: money(t.salesRevenue || 0), delta: 'products only', tint: 'linear-gradient(135deg,#6c5cff,#a855f7)' }),
      statTile({ icon: '🏷️', label: "Today's Cost", value: money(t.cost || 0), delta: 'at time of sale', tint: 'linear-gradient(135deg,#ffb020,#ff5c7a)' }),
      statTile({ icon: '📦', label: "Today's Orders", value: num(t.orders || 0), delta: `${num(t.items || 0)} items sold`, tint: 'linear-gradient(135deg,#22d3ee,#6c5cff)' }),
    ]));

    // Today by payment method: money received via Binance / Bybit / Cryptomus
    // (incl. wallet top-ups) and orders paid from wallet balance.
    const tm = d.todayMethods || {};
    const mt = (k) => tm[k] || { orders: 0, amount: 0, topups: 0 };
    const sub = (m) => `${num(m.orders)} orders${m.topups ? ` (${num(m.topups)} top-ups)` : ''}`;
    // Crypto gateways: shown while switched on, or while they still have
    // orders (today for the tile, last 14 days for the table column).
    const prov = d.providers || { CRYPTOMUS: true };
    const GATEWAYS = [
      { key: 'CRYPTOMUS', label: 'Cryptomus', icon: '🪙', tint: 'linear-gradient(135deg,#22d3ee,#6c5cff)' },
      { key: 'NOWPAYMENTS', label: 'NOWPayments', icon: '🌐', tint: 'linear-gradient(135deg,#37d399,#6c5cff)' },
      { key: 'EPS', label: 'EPS (BDT)', icon: '🇧🇩', tint: 'linear-gradient(135deg,#16a34a,#dc2626)' },
    ];
    const series = d.series || [];
    const tileGateways = GATEWAYS.filter((g) => prov[g.key] || mt(g.key).orders > 0);
    const colGateways = GATEWAYS.filter((g) => prov[g.key] || series.some((day) => day.methods?.[g.key]?.orders > 0));
    const methodTiles = [
      statTile({ icon: '🟡', label: 'Binance Today', value: money(mt('BINANCE').amount), delta: sub(mt('BINANCE')), tint: 'linear-gradient(135deg,#ffb020,#f59e0b)' }),
      statTile({ icon: '🟠', label: 'Bybit Today', value: money(mt('BYBIT').amount), delta: sub(mt('BYBIT')), tint: 'linear-gradient(135deg,#ff8a3d,#ff5c7a)' }),
      ...tileGateways.map((g) => statTile({
        icon: g.icon,
        label: `${g.label} Today${prov[g.key] ? '' : ' (off)'}`,
        value: money(mt(g.key).amount),
        delta: sub(mt(g.key)),
        tint: g.tint,
      })),
      statTile({ icon: '👛', label: 'Paid by Balance Today', value: num(mt('BALANCE').orders), delta: `${money(mt('BALANCE').amount)} from wallet`, tint: 'linear-gradient(135deg,#37d399,#22d3ee)' }),
    ];
    wrap.appendChild(el('div', { class: `grid cols-${methodTiles.length >= 5 ? 5 : 4}`, style: 'margin-top:18px' }, methodTiles));

    // Daily history, last 14 days (Bangladesh days), newest first.
    const hist = [...series].reverse().map((day) => {
      const m = (k) => (day.methods && day.methods[k]) || { orders: 0, amount: 0 };
      return el('tr', {}, [
        el('td', { text: day.date }),
        el('td', { text: num(day.orders) }),
        el('td', { text: `${money(m('BINANCE').amount)} (${num(m('BINANCE').orders)})` }),
        el('td', { text: `${money(m('BYBIT').amount)} (${num(m('BYBIT').orders)})` }),
        ...colGateways.map((g) => el('td', { text: `${money(m(g.key).amount)} (${num(m(g.key).orders)})` })),
        el('td', { text: `${num(m('BALANCE').orders)} · ${money(m('BALANCE').amount)}` }),
      ]);
    });
    const receivedVia = ['Binance', 'Bybit', ...colGateways.map((g) => g.label)].join('/');
    wrap.appendChild(el('div', { class: 'card', style: 'margin-top:18px' }, [
      el('div', { class: 'card-head' }, [el('div', {}, [
        el('h3', { text: 'Daily orders by payment method' }),
        el('div', { class: 'sub', text: `Amount (orders) per day · ${receivedVia} include wallet top-ups · Balance = orders paid from wallet` }),
      ])]),
      el('div', { class: 'table-wrap' }, [el('table', { class: 'table' }, [
        el('thead', {}, [el('tr', {}, ['Date', 'Orders', 'Binance', 'Bybit', ...colGateways.map((g) => g.label), 'Balance'].map((h) => el('th', { text: h })))]),
        el('tbody', {}, hist),
      ])]),
    ]));

    // Profit row — product sales only, top-ups excluded.
    const profitTiles = el('div', { class: 'grid cols-4', style: 'margin-top:18px' }, [
      statTile({ icon: '🛍️', label: 'Sales Revenue', value: money(s.salesRevenue || 0), delta: 'products only', tint: 'linear-gradient(135deg,#6c5cff,#22d3ee)' }),
      statTile({ icon: '🏷️', label: 'Cost of Goods', value: money(s.totalCost || 0), delta: 'at time of sale', tint: 'linear-gradient(135deg,#ffb020,#ff5c7a)' }),
      statTile({ icon: (s.profit || 0) >= 0 ? '📈' : '📉', label: 'Profit', value: money(s.profit || 0), delta: `${s.margin || 0}% margin`, tint: 'linear-gradient(135deg,#37d399,#6c5cff)' }),
      statTile({ icon: '⚠️', label: 'Lines Without Cost', value: num(s.linesMissingCost || 0), delta: s.linesMissingCost ? 'profit overstated' : 'all costed', tint: 'linear-gradient(135deg,#94a3b8,#64748b)' }),
    ]);
    wrap.appendChild(profitTiles);

    // Per-product profit table
    if (Array.isArray(d.productProfit) && d.productProfit.length) {
      const rows = d.productProfit.map((r) =>
        el('tr', {}, [
          el('td', { text: `${r.emoji || ''} ${r.name}` }),
          el('td', { text: num(r.qty) }),
          el('td', { text: money(r.revenue) }),
          el('td', { text: money(r.cost) }),
          el('td', { class: r.profit >= 0 ? 'ok' : 'bad', text: money(r.profit) }),
          el('td', { text: r.revenue > 0 ? `${Math.round((r.profit / r.revenue) * 100)}%` : '—' }),
        ])
      );
      const profitCard = el('div', { class: 'card', style: 'margin-top:18px' }, [
        el('div', { class: 'card-head' }, [
          el('div', {}, [
            el('h3', { text: 'Profit by product' }),
            el('div', { class: 'sub', text: 'Cost is the value recorded at the time of each sale' }),
          ]),
        ]),
        el('div', { class: 'table-wrap' }, [
          el('table', { class: 'table' }, [
            el('thead', {}, [
              el('tr', {}, ['Product', 'Sold', 'Revenue', 'Cost', 'Profit', 'Margin'].map((h) => el('th', { text: h }))),
            ]),
            el('tbody', {}, rows),
          ]),
        ]),
      ]);
      wrap.appendChild(profitCard);
    }

    const row = el('div', { class: 'grid cols-2', style: 'margin-top:18px' });
    // Revenue chart card
    const chartCard = el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('div', {}, [el('h3', { text: 'Revenue · last 14 days' }), el('div', { class: 'sub', text: 'Paid & delivered orders' })])]),
      el('div', { class: 'chart-wrap' }, [el('canvas', { id: 'revChart' })]),
    ]);
    row.appendChild(chartCard);

    // Top products card
    const topBody = d.topProducts.length
      ? el('div', {}, d.topProducts.map((t) => el('div', { class: 'row-flex', style: 'padding:9px 0;border-bottom:1px solid var(--stroke)' }, [
          el('span', { style: 'font-size:20px', text: t.emoji }),
          el('div', { class: 't-strong', text: t.name }),
          el('div', { class: 'right t-muted', text: `${t.qty} sold` }),
          el('div', { style: 'width:90px;text-align:right;font-weight:700', text: money(t.revenue) }),
        ])))
      : emptyState('📦', 'No sales yet');
    const topCard = el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: '🔥 Top Products' })]),
      topBody,
    ]);
    row.appendChild(topCard);
    wrap.appendChild(row);

    // Low stock + recent orders
    const row2 = el('div', { class: 'grid cols-2', style: 'margin-top:18px' });
    const lowBody = d.lowStock.length
      ? el('div', {}, d.lowStock.map((p) => el('div', { class: 'row-flex', style: 'padding:9px 0;border-bottom:1px solid var(--stroke)' }, [
          el('span', { style: 'font-size:18px', text: p.emoji }),
          el('div', { class: 't-strong', text: p.name }),
          el('div', { class: `right stock-chip ${p.stock === 0 ? 'zero' : 'low'}`, text: p.stock === 0 ? 'OUT' : `${p.stock} left` }),
        ])))
      : emptyState('✅', 'All products well stocked');
    row2.appendChild(el('div', { class: 'card' }, [el('div', { class: 'card-head' }, [el('h3', { text: '⚠️ Low Stock' })]), lowBody]));

    const recentBody = d.recentOrders.length
      ? el('div', { class: 'table-wrap' }, [ordersTable(d.recentOrders, true)])
      : emptyState('🧾', 'No orders yet');
    row2.appendChild(el('div', { class: 'card', style: 'grid-column:auto' }, [el('div', { class: 'card-head' }, [el('h3', { text: '🕑 Recent Orders' })]), recentBody]));
    wrap.appendChild(row2);

    mount(wrap);

    // draw chart
    const ctx = document.getElementById('revChart');
    if (chart) { chart.destroy(); chart = null; }
    const grad = ctx.getContext('2d').createLinearGradient(0, 0, 0, 260);
    grad.addColorStop(0, 'rgba(108,92,255,.5)');
    grad.addColorStop(1, 'rgba(108,92,255,0)');
    chart = new Chart(ctx, {
      type: 'line',
      data: {
        labels: d.series.map((p) => p.date.slice(5)),
        datasets: [{
          label: 'Revenue', data: d.series.map((p) => p.revenue),
          borderColor: '#8b7bff', backgroundColor: grad, fill: true, tension: .38,
          borderWidth: 2.5, pointRadius: 0, pointHoverRadius: 5, pointHoverBackgroundColor: '#22d3ee',
        }],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => money(c.parsed.y) } } },
        scales: {
          x: { grid: { display: false }, ticks: { color: '#6b739a', maxTicksLimit: 8 } },
          y: { grid: { color: 'rgba(255,255,255,.05)' }, ticks: { color: '#6b739a', callback: (v) => money(v) }, beginAtZero: true },
        },
      },
    });
  }

  function ordersTable(orders, compact) {
    const table = el('table');
    table.appendChild(el('thead', {}, [el('tr', {}, [
      el('th', { text: 'Order' }), el('th', { text: 'Customer' }), el('th', { text: 'Items' }),
      el('th', { text: 'Amount' }), el('th', { text: 'Status' }), el('th', { text: compact ? 'When' : 'Created' }),
    ])]));
    const tb = el('tbody');
    for (const o of orders) {
      tb.appendChild(el('tr', { style: 'cursor:pointer', onclick: () => orderDetail(o.id) }, [
        el('td', { class: 'mono t-strong' }, [o.publicId, o.brand ? el('div', { class: 't-muted', style: 'font-size:11px', text: '🏪 ' + o.brand }) : null]),
        el('td', {}, [customerCell(o.user)]),
        el('td', { class: 't-muted', text: truncate(o.summary, 40) }),
        el('td', { class: 't-strong', text: money(o.amount, o.currency) }),
        el('td', {}, [badge(o.status)]),
        el('td', { class: 't-muted', text: compact ? timeAgo(o.createdAt) : dateTime(o.createdAt) }),
      ]));
    }
    table.appendChild(tb);
    return table;
  }

  function customerCell(u) {
    if (!u) return el('span', { class: 't-muted', text: '—' });
    const name = u.username ? '@' + u.username : (u.firstName || 'User');
    return el('div', {}, [el('div', { class: 't-strong', text: name }), el('div', { class: 't-muted mono', style: 'font-size:11px', text: u.telegramId })]);
  }

  // ============================ PRODUCTS ============================
  async function products() {
    loading();
    let data;
    try { data = await API.products(); } catch (e) { return mount(errorBox(e)); }
    const list = data.products;

    const title = el('h2', { class: 'topbar-title', text: `${list.length} Products`, style: 'font-size:16px' });
    const search = el('input', { type: 'search', placeholder: '🔍 Search products…', style: 'width:240px', autocomplete: 'off' });
    const head = el('div', { class: 'toolbar' }, [
      el('div', { class: 'grow' }, [title]),
      search,
      el('button', { class: 'btn', html: '✨ Match emoji', onclick: () => emojiMatchModal() }),
      el('button', { class: 'btn', html: '📁 Groups', onclick: () => groupsModal() }),
      el('button', { class: 'btn btn-primary', html: '＋ New Product', onclick: () => productModal(null) }),
    ]);

    const grid = el('div', { class: 'prod-grid' });
    const renderGrid = () => {
      const q = search.value.trim().toLowerCase();
      const shown = q
        ? list.filter((p) => [p.name, p.description, p.category?.name, p.supplierName].some((v) => String(v || '').toLowerCase().includes(q)))
        : list;
      title.textContent = q ? `${shown.length} of ${list.length} Products` : `${list.length} Products`;
      grid.innerHTML = '';
      if (!list.length) grid.appendChild(emptyState('🏷️', 'No products yet — create your first one'));
      else if (!shown.length) grid.appendChild(emptyState('🔍', `No product matches “${search.value.trim()}”`));
      for (const p of shown) grid.appendChild(productCard(p));
    };
    search.oninput = renderGrid;
    renderGrid();

    mount(el('div', {}, [head, grid]));
    search.focus();
  }

  function productCard(p) {
    const stockChip = p.usesStock
      ? el('span', { class: `stock-chip ${p.stock === 0 ? 'zero' : p.stock <= 3 ? 'low' : ''}`, text: p.stock === 0 ? 'Out of stock' : `${p.stock} in stock` })
      : el('span', { class: 'stock-chip', text: '♾️ Unlimited' });
    const activeChip = p.isActive ? null : el('span', { class: 'badge EXPIRED', text: 'Hidden' });
    const supplierChip = p.supplierId ? el('span', { class: 'badge PAID', text: `🚚 ${p.supplierName || 'Supplier'}` }) : null;
    const discChip = p.resellerDiscountPct > 0 ? el('span', { class: 'badge DELIVERED', title: 'Reseller API discount', text: `🤝 -${p.resellerDiscountPct}%` }) : null;
    const groupChip = p.category ? el('span', { class: 'badge PAID', title: 'Group in the bot', text: `📁 ${p.category.name}` }) : null;
    return el('div', { class: 'card prod-card' + (p.isActive ? '' : ' dim') }, [
      el('div', { class: 'prod-top' }, [
        el('div', { class: 'prod-emoji', text: p.emoji }),
        el('div', {}, [el('div', { class: 'prod-name', text: p.name }), el('div', { class: 'prod-price', text: money(p.price) })]),
      ]),
      el('div', { class: 'prod-meta' }, [stockChip, groupChip, supplierChip, discChip, activeChip]),
      el('div', { class: 'prod-actions' }, [
        p.usesStock && !p.supplierId ? el('button', { class: 'btn btn-sm btn-good', html: '📦 Stock', onclick: () => stockModal(p) }) : null,
        el('button', { class: 'btn btn-sm', html: '✎ Edit', onclick: () => productModal(p) }),
        el('button', { class: 'btn btn-sm btn-danger', html: '🗑', onclick: () => deleteProduct(p) }),
      ]),
    ]);
  }

  // Give products and groups the premium emoji of the brand in their name.
  async function emojiMatchModal() {
    let items;
    try { items = (await API.get('/products/meta/emoji-match')).items; } catch (e) { return toast(e.message, 'bad'); }
    const NOTE = { ok: '✅ already matched', other_premium: 'has another premium emoji', plain: 'normal emoji now', no_match: 'no match, set it in Edit' };
    const can = items.filter((i) => i.state === 'other_premium' || i.state === 'plain');
    const rest = items.filter((i) => !can.includes(i));
    // Replacing an emoji somebody picked by hand is the admin's call: not pre-ticked.
    const ticks = new Set(can.filter((i) => i.state === 'plain').map((i) => i.key));
    const row = (i) => el('label', { class: 'row-flex', style: `padding:8px 0;border-bottom:1px solid var(--stroke);${can.includes(i) ? 'cursor:pointer' : 'opacity:.6'}` }, [
      can.includes(i)
        ? el('input', { type: 'checkbox', class: 'em-tick', style: 'width:18px;height:18px;flex:none', checked: ticks.has(i.key) ? 'checked' : null, onchange: (e) => { if (e.target.checked) ticks.add(i.key); else ticks.delete(i.key); } })
        : el('span', { style: 'width:18px;flex:none' }),
      el('div', { style: 'flex:1;min-width:0' }, [
        el('div', { class: 't-strong', text: `${i.isGroup ? '📁 ' : ''}${i.name}` }),
        el('div', { class: 't-muted', style: 'font-size:12px', text: NOTE[i.state] }),
      ]),
      el('span', { style: 'white-space:nowrap', text: can.includes(i) ? `${i.current} → ${i.next}` : i.current }),
    ]);
    const box = el('div', { style: 'max-height:55vh;overflow:auto' }, [...can, ...rest].map(row));
    const all = el('button', { class: 'btn btn-sm', text: 'Tick all' });
    all.onclick = () => { can.forEach((i) => ticks.add(i.key)); box.querySelectorAll('.em-tick').forEach((c) => { c.checked = true; }); };
    const busy = async (btn, fn) => { btn.disabled = true; try { await fn(); } catch (e) { toast(e.message, 'bad'); } btn.disabled = false; };
    const show = el('button', { class: 'btn', text: '👁 Show me in Telegram' });
    show.onclick = () => busy(show, async () => { await API.post('/products/meta/emoji-match/preview'); toast('Sent to the admins in Telegram'); });
    const save = el('button', { class: 'btn btn-primary', text: 'Change ticked' });
    save.onclick = () => busy(save, async () => {
      if (!ticks.size) return toast('Tick at least one product', 'bad');
      const r = await API.post('/products/meta/emoji-match', { keys: [...ticks] });
      closeModal(); toast(`${r.updated} emoji updated`); products();
    });
    modal({
      title: '✨ Match premium emoji to names',
      subtitle: 'A browser can only show the normal version of each emoji. Use “Show me in Telegram” to see the premium ones before you change anything.',
      body: el('div', {}, [can.length ? el('div', { style: 'margin-bottom:8px' }, [all]) : null, box]),
      footer: [el('button', { class: 'btn btn-ghost', text: 'Close', onclick: closeModal }), show, can.length ? save : null].filter(Boolean),
      wide: true,
    });
  }

  // Groups (folders) like "ChatGPT" that hold several products in the bot.
  async function groupsModal() {
    let cats;
    try { cats = (await API.categories()).categories; } catch (e) { return toast(e.message, 'bad'); }
    const nameIn = el('input', { placeholder: 'Group name, e.g. ChatGPT' });
    const emojiIn = el('input', { value: '📁', maxlength: '8', style: 'width:70px' });
    const emojiIdIn = el('input', { placeholder: 'Premium emoji ID (optional)', inputmode: 'numeric', style: 'width:230px' });
    const add = el('button', { class: 'btn btn-primary', text: '＋ Add group' });
    add.onclick = async () => {
      if (!nameIn.value.trim()) return toast('Enter a group name', 'bad');
      try { await API.post('/products/meta/categories', { name: nameIn.value.trim(), emoji: emojiIn.value.trim() || '📁', emojiId: emojiIdIn.value.trim() }); toast('Group added'); closeModal(); groupsModal(); }
      catch (e) { toast(e.message, 'bad'); }
    };
    const rows = cats.length
      ? cats.map((c) => el('div', { class: 'row-flex', style: 'padding:8px 0;border-bottom:1px solid var(--stroke);justify-content:space-between' }, [
          el('span', { class: 't-strong', text: `${c.emoji} ${c.name}` }),
          (() => {
            const idIn = el('input', { value: c.emojiId || '', placeholder: 'Premium emoji ID', inputmode: 'numeric', style: 'width:190px' });
            const saveId = el('button', { class: 'btn btn-sm', text: 'Save emoji', onclick: async () => {
              try { await API.put(`/products/meta/categories/${c.id}`, { emoji: c.emoji, emojiId: idIn.value.trim() }); toast('Group emoji saved'); } catch (e) { toast(e.message, 'bad'); }
            } });
            return el('span', { class: 'row-flex', style: 'gap:6px' }, [idIn, saveId]);
          })(),
          el('button', { class: 'btn btn-sm btn-danger', text: 'Delete', onclick: async () => {
            if (!(await confirmDialog({ title: 'Delete group?', message: `“${c.name}” will be removed. Its products stay in the shop as normal products.`, confirmText: 'Delete', danger: true }))) return;
            try { await API.del(`/products/meta/categories/${c.id}`); toast('Group deleted'); closeModal(); groupsModal(); products(); } catch (e) { toast(e.message, 'bad'); }
          } }),
        ]))
      : [el('div', { class: 'hint', text: 'No groups yet.' })];
    modal({
      title: '📁 Product groups',
      subtitle: 'A group shows as one button in the bot; tapping it lists its products (e.g. ChatGPT → Plus, GO). Assign a product to a group from its Edit screen. Products without a group stay as normal buttons.',
      body: el('div', {}, [el('div', { class: 'row-flex', style: 'gap:8px;margin-bottom:12px' }, [emojiIn, emojiIdIn, nameIn, add]), el('div', { class: 'hint', style: 'margin-bottom:8px', text: 'Premium emoji ID: send the premium emoji to the bot as admin to get its ID. Leave empty for a normal emoji.' }), ...rows]),
      footer: [el('button', { class: 'btn btn-ghost', text: 'Close', onclick: closeModal })],
    });
  }

  async function productModal(p) {
    const isNew = !p;
    let cats = [];
    try { cats = (await API.categories()).categories; } catch { /* group picker just stays empty */ }
    const f = (id) => document.getElementById(id);
    const body = el('div', { class: 'form-grid' }, [
      field('Group (optional)', `<select id="p-cat"><option value="">— No group (shown directly in the shop) —</option>${cats.map((c) => `<option value="${c.id}" ${p?.categoryId === c.id ? 'selected' : ''}>${esc(c.emoji)} ${esc(c.name)}</option>`).join('')}</select><span class="hint">Put this product inside a group like “ChatGPT”. Create groups with the 📁 Groups button.</span>`, true),
      field('Emoji', `<input id="p-emoji" value="${esc(p?.emoji || '🛍️')}" maxlength="8" />`),
      field('Premium emoji ID (optional)', `<input id="p-emoji-id" inputmode="numeric" placeholder="e.g. 5321197740800120767" value="${esc(p?.emojiId || '')}" /><span class="hint">Shown in the Telegram bot instead of the emoji. Send the premium emoji to the bot as admin to get its ID. Leave empty for a normal emoji.</span>`),
      field('Price (USD)', `<input id="p-price" type="number" step="0.01" min="0" value="${p?.price ?? ''}" />`),
      field('Your cost (USD)', `<input id="p-cost" type="number" step="0.01" min="0" value="${p?.cost ?? 0}" /><span class="hint">What this item costs you. Used for profit only — never shown to customers.</span>`),
      field('Reseller API discount (%)', `<input id="p-rdisc" type="number" step="0.1" min="0" max="100" placeholder="0 = no discount" value="${p?.resellerDiscountPct ? p.resellerDiscountPct : ''}" /><span class="hint">Resellers ordering through your API pay this much less on this product (e.g. 2 = 2% off). Normal bot customers still pay the full price. Leave empty for no discount.</span>`, true),
      field('Name', `<input id="p-name" value="${esc(p?.name || '')}" />`, true),
      field('Description', `<textarea id="p-desc" placeholder="Shown on the product page">${esc(p?.description || '')}</textarea>`, true),
      field('Uses stock inventory', `<label class="switch"><input type="checkbox" id="p-stock" ${p?.usesStock !== false ? 'checked' : ''}/><span class="track"></span></label><span class="hint">Off = unlimited, delivers fixed content</span>`, true),
      field('Fixed delivery content (when stock is off)', `<textarea id="p-fixed" placeholder="Delivered to buyer. Supports {order_id}">${esc(p?.fixedContent || '')}</textarea>`, true),
      field('Active (visible in shop)', `<label class="switch"><input type="checkbox" id="p-active" ${p?.isActive !== false ? 'checked' : ''}/><span class="track"></span></label>`, true),
    ]);
    if (!isNew) body.insertBefore(await sourcePicker(p), body.firstChild);
    const save = el('button', { class: 'btn btn-primary', text: isNew ? 'Create Product' : 'Save Changes' });
    save.onclick = async () => {
      const payload = {
        name: f('p-name').value.trim(), emoji: f('p-emoji').value.trim() || '🛍️',
        emojiId: f('p-emoji-id').value.trim(),
        description: f('p-desc').value, price: parseFloat(f('p-price').value),
        cost: parseFloat(f('p-cost').value) || 0,
        resellerDiscountPct: f('p-rdisc').value.trim(),
        categoryId: f('p-cat').value || null,
        usesStock: f('p-stock').checked, fixedContent: f('p-fixed').value,
        isActive: f('p-active').checked,
      };
      if (!payload.name || !(payload.price >= 0)) return toast('Name and a valid price are required', 'bad');
      save.disabled = true;
      try {
        if (isNew) await API.post('/products', payload);
        else await API.put(`/products/${p.id}`, payload);
        toast(isNew ? 'Product created' : 'Product updated');
        closeModal(); products();
      } catch (e) { toast(e.message, 'bad'); save.disabled = false; }
    };
    modal({ title: isNew ? 'New Product' : 'Edit Product', body, footer: [el('button', { class: 'btn btn-ghost', text: 'Cancel', onclick: closeModal }), save], wide: true });
  }

  // "Stock source" block of the Edit screen: feed this product from your own
  // stock or from a supplier's variant, and switch whenever you like.
  async function sourcePicker(p) {
    const box = el('div', { class: 'field full', style: 'border:1px solid var(--stroke);border-radius:12px;padding:12px' });
    let opts;
    try { opts = await API.get(`/products/${p.id}/source-options`); } catch (e) { box.appendChild(el('div', { class: 'hint', text: e.message })); return box; }

    const srcSel = el('select');
    srcSel.appendChild(el('option', { value: 'own', text: '📦 My own stock (I add stock myself)' }));
    for (const s of opts.suppliers) srcSel.appendChild(el('option', { value: String(s.id), text: `🚚 ${s.name} (supplier API)` }));
    srcSel.value = opts.current.supplierId ? String(opts.current.supplierId) : 'own';

    const varSel = el('select');
    const apply = el('button', { class: 'btn btn-sm btn-primary', text: 'Switch source' });
    const note = el('div', { class: 'hint', style: 'margin-top:8px' });

    const loadVariants = async () => {
      varSel.innerHTML = '';
      if (srcSel.value === 'own') { varSel.style.display = 'none'; note.textContent = 'Customers get items from the stock you add with the 📦 Stock button. Keep your own price and cost.'; return; }
      varSel.style.display = '';
      varSel.appendChild(el('option', { value: '', text: 'Loading…' }));
      try {
        const r = await API.get(`/products/${p.id}/source-options?supplierId=${srcSel.value}`);
        varSel.innerHTML = '';
        if (!r.variants.length) varSel.appendChild(el('option', { value: '', text: 'No products — press Sync on the Suppliers page' }));
        for (const v of r.variants) varSel.appendChild(el('option', { value: v.variantId, text: `${v.name} · supplier price ${v.supplierPrice} · stock ${v.stock}` }));
        if (opts.current.supplierId === Number(srcSel.value) && opts.current.variantId) varSel.value = opts.current.variantId;
      } catch (e) { varSel.innerHTML = ''; varSel.appendChild(el('option', { value: '', text: e.message })); }
      note.textContent = 'Price and cost are set from the supplier price + that supplier’s markup. Orders are bought from this supplier automatically.';
    };
    srcSel.onchange = loadVariants;

    apply.onclick = async () => {
      const own = srcSel.value === 'own';
      if (!own && !varSel.value) return toast('Pick the supplier product', 'bad');
      apply.disabled = true;
      try {
        await API.post(`/products/${p.id}/source`, own ? { source: 'own' } : { source: 'supplier', supplierId: Number(srcSel.value), variantId: varSel.value });
        toast(own ? 'Now using your own stock' : 'Supplier source switched');
        closeModal(); products();
      } catch (e) { toast(e.message, 'bad'); apply.disabled = false; }
    };

    box.appendChild(el('div', { class: 't-strong', style: 'margin-bottom:8px', text: '🔀 Stock source' }));
    box.appendChild(el('div', { class: 'row-flex', style: 'gap:8px;flex-wrap:wrap' }, [srcSel, varSel, apply]));
    box.appendChild(note);
    await loadVariants();
    return box;
  }

  async function deleteProduct(p) {
    if (!(await confirmDialog({ title: 'Delete product?', message: `“${p.name}” will be permanently deleted, with its unsold stock. Past orders and profit history stay in the dashboard.`, confirmText: 'Delete', danger: true }))) return;
    try { await API.del(`/products/${p.id}`); toast('Product deleted'); products(); }
    catch (e) { toast(e.message, 'bad'); }
  }

  async function stockModal(p) {
    const m = modal({
      title: `📦 Stock · ${p.emoji} ${p.name}`,
      subtitle: 'Paste one item (code/account) per line. Each line becomes one deliverable unit.',
      body: el('div', {}, [spinner()]),
      wide: true,
    });
    let data;
    try { data = await API.stock(p.id); } catch (e) { return toast(e.message, 'bad'); }

    const textarea = el('textarea', { id: 'stock-input', placeholder: 'ACCOUNT-1:pass\nACCOUNT-2:pass\nCODE-XXXX-YYYY', style: 'min-height:150px' });
    const info = el('div', { class: 'row-flex', style: 'margin:12px 0' }, [
      el('span', { class: 'stock-chip', text: `${data.available} available` }),
      el('span', { class: 'badge EXPIRED', text: `${data.sold} sold` }),
      el('button', { class: 'btn btn-sm btn-danger right', html: '🧹 Clear unsold', onclick: async () => {
        if (!(await confirmDialog({ title: 'Clear unsold stock?', message: 'Deletes all unsold items for this product.', confirmText: 'Clear', danger: true }))) return;
        try { await API.del(`/stock/product/${p.id}/clear`); toast('Unsold stock cleared'); stockModal(p); } catch (e) { toast(e.message, 'bad'); }
      } }),
    ]);

    const listWrap = el('div', { class: 'table-wrap', style: 'max-height:220px;overflow-y:auto' });
    const t = el('table'); t.appendChild(el('thead', {}, [el('tr', {}, [el('th', { text: 'Content' }), el('th', { text: 'Status' }), el('th', { text: '' })])]));
    const tb = el('tbody');
    for (const it of data.items) {
      tb.appendChild(el('tr', {}, [
        el('td', { class: 'mono', text: truncate(it.content, 46) }),
        el('td', {}, [el('span', { class: `badge ${it.isSold ? 'DELIVERED' : 'PAID'}`, text: it.isSold ? 'sold' : 'available' })]),
        el('td', {}, [it.isSold ? el('span', { class: 't-muted', text: dateTime(it.soldAt) }) : el('button', { class: 'btn btn-sm btn-danger', text: '✕', onclick: async () => { try { await API.del(`/stock/${it.id}`); toast('Removed'); stockModal(p); } catch (e) { toast(e.message, 'bad'); } } })]),
      ]));
    }
    t.appendChild(tb); listWrap.appendChild(data.items.length ? t : emptyState('📭', 'No stock items yet'));

    const addBtn = el('button', { class: 'btn btn-primary', html: '＋ Add stock' });
    addBtn.onclick = async () => {
      const content = textarea.value.trim();
      if (!content) return toast('Paste at least one line', 'bad');
      addBtn.disabled = true;
      try { const r = await API.post(`/stock/product/${p.id}`, { content }); toast(`Added ${r.added} item(s)`); textarea.value = ''; stockModal(p); }
      catch (e) { toast(e.message, 'bad'); addBtn.disabled = false; }
    };

    m.querySelector('.modal-head').insertAdjacentElement('afterend',
      el('div', {}, [
        el('div', { class: 'field' }, [el('span', { text: 'Add new stock' }), textarea]),
        el('div', { class: 'modal-foot', style: 'margin-top:12px' }, [addBtn]),
        info, listWrap,
        el('div', { class: 'modal-foot' }, [el('button', { class: 'btn btn-ghost', text: 'Done', onclick: () => { closeModal(); products(); } })]),
      ])
    );
    // remove the spinner we injected as body
    const spin = m.querySelector('.loading'); if (spin) spin.remove();
  }

  // ============================ ORDERS ============================
  const orderState = { status: 'ALL', search: '', page: 1 };
  async function orders() {
    const wrap = el('div');
    const statuses = ['ALL', 'PENDING', 'PAID', 'DELIVERED', 'EXPIRED', 'CANCELLED', 'REFUNDED', 'FAILED'];
    const seg = el('div', { class: 'seg' }, statuses.map((s) =>
      el('button', { class: orderState.status === s ? 'active' : '', text: s === 'ALL' ? 'All' : s[0] + s.slice(1).toLowerCase(), onclick: () => { orderState.status = s; orderState.page = 1; orders(); } })));
    const search = el('div', { class: 'search grow' }, [el('input', { placeholder: 'Search order id, username, telegram id…', value: orderState.search, onkeydown: (e) => { if (e.key === 'Enter') { orderState.search = e.target.value.trim(); orderState.page = 1; orders(); } } })]);
    wrap.appendChild(el('div', { class: 'toolbar' }, [seg, search]));

    const container = el('div', {}, [spinner()]);
    wrap.appendChild(container);
    mount(wrap);

    let data;
    try { data = await API.orders({ status: orderState.status, search: orderState.search, page: orderState.page, pageSize: 25 }); }
    catch (e) { container.innerHTML = ''; container.appendChild(errorBox(e)); return; }

    container.innerHTML = '';
    if (!data.orders.length) { container.appendChild(el('div', { class: 'card' }, [emptyState('🧾', 'No orders match')])); return; }
    container.appendChild(el('div', { class: 'table-wrap' }, [ordersTable(data.orders)]));
    container.appendChild(pager(data, (pg) => { orderState.page = pg; orders(); }));
  }

  async function orderDetail(id) {
    modal({ title: 'Order', body: el('div', {}, [spinner()]), wide: true });
    let data;
    try { data = (await API.order(id)).order; } catch (e) { return toast(e.message, 'bad'); }

    const o = data;
    const actions = el('div', { class: 'modal-foot', style: 'flex-wrap:wrap' }, []);
    const act = (label, cls, fn) => { const b = el('button', { class: `btn btn-sm ${cls}`, html: label }); b.onclick = async () => { b.disabled = true; try { await fn(); } catch (e) { toast(e.message, 'bad'); b.disabled = false; } }; return b; };
    // NOWPayments orders get an inline Payment ID box (no prompt/alert popups,
    // which some browsers block) and can be re-checked even after expiry.
    const isNow = o.method === 'NOWPAYMENTS';
    let nowPanel = null;
    if (isNow && ['PENDING', 'EXPIRED', 'FAILED'].includes(o.status)) {
      const pidIn = el('input', { class: 'mono', placeholder: 'Payment ID from the NOWPayments page, e.g. 6208831262', value: o.paymentRef || '' });
      const result = el('div', { class: 'hint', style: 'margin-top:8px;white-space:pre-wrap' });
      const btn = el('button', { class: 'btn btn-sm btn-good', html: '🔄 Check with NOWPayments' });
      btn.onclick = async () => {
        btn.disabled = true;
        result.textContent = 'Checking…';
        try {
          const pid = pidIn.value.trim();
          const r = await API.post(`/orders/${o.id}/recheck`, pid ? { paymentId: pid } : {});
          result.textContent = `Status: ${r.status}${r.diagnosis ? '\n' + r.diagnosis : ''}`;
          if (r.status === 'PAID') { toast('Payment confirmed — delivering'); closeModal(); orderDetail(o.id); return; }
        } catch (e) { result.textContent = 'Error: ' + e.message; }
        btn.disabled = false;
      };
      nowPanel = el('div', { class: 'card', style: 'margin-top:16px' }, [
        el('div', { class: 't-strong', text: '🌐 NOWPayments payment check' }),
        el('div', { class: 'row-flex', style: 'margin-top:8px' }, [pidIn, btn]),
        result,
      ]);
    } else if (o.status === 'PENDING') {
      actions.appendChild(act('🔄 Re-check payment', 'btn-good', async () => { const r = await API.post(`/orders/${o.id}/recheck`); toast(`Status: ${r.status}`); closeModal(); orderDetail(o.id); }));
    }
    if (['PAID', 'DELIVERED'].includes(o.status)) actions.appendChild(act('📤 Re-deliver', 'btn-good', async () => { await API.post(`/orders/${o.id}/redeliver`); toast('Delivery re-sent'); }));
    if (['PAID', 'DELIVERED'].includes(o.status)) actions.appendChild(act('↩️ Mark refunded', '', async () => { await API.post(`/orders/${o.id}/refund`); toast('Marked refunded'); closeModal(); orderDetail(o.id); }));
    if (o.status === 'PENDING') actions.appendChild(act('✕ Cancel', 'btn-danger', async () => { await API.post(`/orders/${o.id}/cancel`); toast('Cancelled'); closeModal(); orderDetail(o.id); }));

    const itemsList = el('div', {}, o.items.map((i) => el('div', { style: 'padding:8px 0;border-bottom:1px solid var(--stroke)' }, [
      el('div', { class: 'row-flex' }, [el('span', { text: i.emoji }), el('span', { class: 't-strong', text: `${i.productName} ×${i.quantity}` }), el('span', { class: 'right t-strong', text: money(i.lineTotal, o.currency) })]),
      i.delivered && i.delivered.length ? el('div', { class: 'deliver-box copyable', title: 'Click to copy', text: i.delivered.join('\n'), onclick: () => copy(i.delivered.join('\n')) }) : null,
    ])));

    const kv = el('div', { class: 'kv' }, [
      el('div', { class: 'k', text: 'Order ID' }), el('div', { class: 'v mono', text: o.publicId }),
      el('div', { class: 'k', text: 'Status' }), el('div', { class: 'v' }, [badge(o.status)]),
      ...(o.brand ? [el('div', { class: 'k', text: 'Brand' }), el('div', { class: 'v', text: o.brand })] : []),
      el('div', { class: 'k', text: 'Customer' }), el('div', { class: 'v', text: (o.user?.username ? '@' + o.user.username : o.user?.firstName || '—') }),
      el('div', { class: 'k', text: 'Telegram ID' }), el('div', { class: 'v mono', text: o.user?.telegramId || '—' }),
      el('div', { class: 'k', text: 'Amount' }), el('div', { class: 'v', text: money(o.amount, o.currency) }),
      el('div', { class: 'k', text: 'Paid in' }), el('div', { class: 'v', text: o.payAmount ? `${o.payAmount} ${o.payCurrency || ''} ${o.network ? '(' + o.network + ')' : ''}` : '—' }),
      el('div', { class: 'k', text: 'Created' }), el('div', { class: 'v', text: dateTime(o.createdAt) }),
      el('div', { class: 'k', text: 'Paid at' }), el('div', { class: 'v', text: dateTime(o.paidAt) }),
      el('div', { class: 'k', text: 'Delivered' }), el('div', { class: 'v', text: dateTime(o.deliveredAt) }),
    ]);

    const timeline = el('div', { class: 'timeline' }, (o.events || []).map((ev) => el('div', { class: 'tl-item' }, [
      el('div', { class: 'tl-dot' }),
      el('div', { class: 'tl-body' }, [el('div', { class: 'tl-type', text: ev.type.replace(/_/g, ' ') }), ev.message ? el('div', { class: 't-muted', text: ev.message }) : null, el('div', { class: 'tl-time', text: dateTime(ev.createdAt) })]),
    ])));

    const body = el('div', {}, [
      el('div', { class: 'grid cols-2' }, [
        el('div', {}, [el('h3', { style: 'font-family:var(--font-head);margin:0 0 10px', text: 'Details' }), kv]),
        el('div', {}, [el('h3', { style: 'font-family:var(--font-head);margin:0 0 10px', text: 'Timeline' }), o.events?.length ? timeline : el('div', { class: 'hint', text: 'No events' })]),
      ]),
      el('h3', { style: 'font-family:var(--font-head);margin:18px 0 6px', text: 'Items' }), itemsList,
      nowPanel,
    ]);

    const m = $('#modal');
    m.innerHTML = '';
    modal({ title: `Order ${o.publicId}`, subtitle: o.payUrl ? 'Hosted invoice active' : '', body, footer: null, wide: true });
    $('#modal').appendChild(actions);
    $('#modal').appendChild(el('div', { class: 'modal-foot' }, [el('button', { class: 'btn btn-ghost', text: 'Close', onclick: closeModal })]));
  }

  // ============================ USERS ============================
  const userState = { search: '', page: 1 };
  async function users() {
    const wrap = el('div');
    const search = el('div', { class: 'search grow' }, [el('input', { placeholder: 'Search username, name, telegram id…', value: userState.search, onkeydown: (e) => { if (e.key === 'Enter') { userState.search = e.target.value.trim(); userState.page = 1; users(); } } })]);
    wrap.appendChild(el('div', { class: 'toolbar' }, [search]));
    const container = el('div', {}, [spinner()]);
    wrap.appendChild(container); mount(wrap);

    let data;
    try { data = await API.users({ search: userState.search, page: userState.page, pageSize: 25 }); }
    catch (e) { container.innerHTML = ''; container.appendChild(errorBox(e)); return; }

    container.innerHTML = '';
    if (!data.users.length) { container.appendChild(el('div', { class: 'card' }, [emptyState('👥', 'No users found')])); return; }

    const table = el('table');
    table.appendChild(el('thead', {}, [el('tr', {}, [el('th', { text: 'Customer' }), el('th', { text: 'Orders' }), el('th', { text: 'Spent' }), el('th', { text: 'Balance' }), el('th', { text: 'Joined' }), el('th', { text: '' })])]));
    const tb = el('tbody');
    for (const u of data.users) {
      tb.appendChild(el('tr', { style: 'cursor:pointer', onclick: () => userDetail(u.id) }, [
        el('td', {}, [customerCell(u), u.isBanned ? el('span', { class: 'badge FAILED', text: 'banned', style: 'margin-top:4px' }) : null]),
        el('td', { class: 't-strong', text: num(u.orders) }),
        el('td', { text: money(u.totalSpent) }),
        el('td', { text: money(u.balance) }),
        el('td', { class: 't-muted', text: timeAgo(u.createdAt) }),
        el('td', {}, [el('span', { class: 'hint', text: '›' })]),
      ]));
    }
    table.appendChild(tb);
    container.appendChild(el('div', { class: 'table-wrap' }, [table]));
    container.appendChild(pager(data, (pg) => { userState.page = pg; users(); }));
  }

  // ============================ REFERRALS ============================
  const refState = { page: 1 };
  async function referrals() {
    loading();
    let d;
    try { d = await API.referrals({ page: refState.page, pageSize: 25 }); } catch (e) { return mount(errorBox(e)); }
    const s = d.summary, rules = d.rules;

    const wrap = el('div');
    // Whole-program switch: off hides Invite & Earn from customers and pays nothing.
    const progSw = el('input', { type: 'checkbox' }); progSw.checked = d.enabled !== false;
    progSw.onchange = async () => {
      const on = progSw.checked;
      if (!on && !confirm('Turn OFF the referral program? Customers will no longer see Invite & Earn, and no join bonus or commission will be paid.')) { progSw.checked = true; return; }
      progSw.disabled = true;
      try { await API.post('/referrals/program', { enabled: on }); toast(on ? 'Referral program is ON' : 'Referral program is OFF — hidden from customers'); referrals(); }
      catch (e) { progSw.checked = !on; toast(e.message, 'bad'); progSw.disabled = false; }
    };
    wrap.appendChild(el('div', { class: 'card', style: 'margin-bottom:14px;display:flex;align-items:center;justify-content:space-between;gap:14px' }, [
      el('div', {}, [
        el('h3', { text: `🎁 Referral program (Invite & Earn): ${progSw.checked ? 'ON' : 'OFF'}` }),
        el('div', { class: 'hint', text: progSw.checked
          ? 'Customers see Invite & Earn in the bot and earn join bonuses and commission.'
          : 'Hidden from customers (menu, /invite). No new referrals, bonuses or commission are paid.' }),
      ]),
      el('label', { class: 'switch' }, [progSw, el('span', { class: 'track' })]),
    ]));
    wrap.appendChild(el('div', { class: 'grid cols-4' }, [
      statTile({ icon: '👥', label: 'Friends Invited', value: num(s.referrals), delta: `+${num(s.referralsToday)} today`, tint: 'linear-gradient(135deg,#37d399,#22d3ee)' }),
      statTile({ icon: '🙋', label: 'Referrers', value: num(s.referrers), delta: `${num(s.buyers)} friends bought`, tint: 'linear-gradient(135deg,#6c5cff,#a855f7)' }),
      statTile({ icon: '🎁', label: 'Join Bonuses Paid', value: money(s.bonusPaid), delta: `${money(rules.joinBonus)} per friend`, tint: 'linear-gradient(135deg,#ffb020,#f59e0b)' }),
      statTile({ icon: '💸', label: 'Commission Paid', value: money(s.commissionPaid), delta: `${rules.commissionPct}% × first ${rules.maxCommissionOrders} orders`, tint: 'linear-gradient(135deg,#22d3ee,#6c5cff)' }),
    ]));
    wrap.appendChild(el('div', { class: 'hint', style: 'margin:14px 2px', text: `Total paid out to referrers: ${money(s.totalPaid)} · Daily limit: ${rules.dailyLimit} referrals per user` }));

    if (!d.referrers.length) {
      wrap.appendChild(el('div', { class: 'card' }, [emptyState('🎁', 'No referrals yet — they will show up here once someone joins through an invite link')]));
      return mount(wrap);
    }

    const table = el('table');
    table.appendChild(el('thead', {}, [el('tr', {}, ['Referrer', 'Invited', 'Today', 'Bought', 'Join bonus', 'Commission', 'Total earned', ''].map((t) => el('th', { text: t })))]));
    const tb = el('tbody');
    for (const r of d.referrers) {
      tb.appendChild(el('tr', { style: 'cursor:pointer', onclick: () => referrerDetail(r.referrerId) }, [
        el('td', {}, [customerCell(r.user), r.user?.referralBlocked ? el('span', { class: 'badge FAILED', text: 'stopped', style: 'margin-top:4px' }) : null]),
        el('td', { class: 't-strong', text: num(r.invited) }),
        el('td', { text: `${r.today}/${rules.dailyLimit}` }),
        el('td', { text: num(r.buyers) }),
        el('td', { text: money(r.bonus) }),
        el('td', { text: money(r.commission) }),
        el('td', { class: 't-strong', text: money(r.total) }),
        el('td', {}, [el('span', { class: 'hint', text: '›' })]),
      ]));
    }
    table.appendChild(tb);
    wrap.appendChild(el('div', { class: 'table-wrap', style: 'margin-top:6px' }, [table]));
    wrap.appendChild(pager(d, (pg) => { refState.page = pg; referrals(); }));
    mount(wrap);
  }

  async function referrerDetail(id) {
    modal({ title: 'Referrer', body: el('div', {}, [spinner()]), wide: true });
    let d;
    try { d = await API.referrer(id); } catch (e) { return toast(e.message, 'bad'); }
    const name = d.referrer.username ? '@' + d.referrer.username : (d.referrer.firstName || 'User');

    const body = el('div');
    body.appendChild(el('div', { class: 'kv' }, [
      el('div', { class: 'k', text: 'Referrer' }), el('div', { class: 'v', text: `${name} (${d.referrer.telegramId})` }),
      el('div', { class: 'k', text: 'Friends invited' }), el('div', { class: 'v', text: num(d.totals.invited) }),
      el('div', { class: 'k', text: 'Join bonuses' }), el('div', { class: 'v', text: money(d.totals.bonus) }),
      el('div', { class: 'k', text: 'Commission' }), el('div', { class: 'v', text: money(d.totals.commission) }),
      el('div', { class: 'k', text: 'Total earned' }), el('div', { class: 't-strong v', text: money(d.totals.earned) }),
    ]));

    const table = el('table');
    table.appendChild(el('thead', {}, [el('tr', {}, ['Friend', 'Joined', 'Spent', 'Commissioned', 'Earned for referrer'].map((t) => el('th', { text: t })))]));
    const tb = el('tbody');
    for (const f of d.friends) {
      const full = f.commissionOrders >= d.maxCommissionOrders;
      tb.appendChild(el('tr', {}, [
        el('td', {}, [customerCell(f.friend)]),
        el('td', { class: 't-muted', text: timeAgo(f.joinedAt) }),
        el('td', { text: money(f.spent) }),
        el('td', { text: `${f.commissionOrders}/${d.maxCommissionOrders}${full ? ' ✓ done' : ''}` }),
        el('td', { class: 't-strong', text: money(f.earned) }),
      ]));
    }
    table.appendChild(tb);
    body.appendChild(el('div', { class: 'table-wrap', style: 'margin-top:14px' }, [table]));

    const blocked = !!d.referrer.referralBlocked;
    body.appendChild(el('div', { style: 'margin-top:14px;display:flex;gap:10px;align-items:center' }, [
      el('button', {
        class: `btn btn-sm ${blocked ? 'btn-good' : 'btn-danger'}`,
        html: blocked ? '✓ Resume referral program' : '⛔ Stop referral program',
        onclick: async () => {
          if (!blocked && !confirm(`Stop referral program for ${name}? They will be notified on Telegram.`)) return;
          try {
            await API.post(`/referrals/${id}/block`, { blocked: !blocked });
            toast(blocked ? 'Referral program resumed' : 'Referral program stopped — user notified');
            closeModal(); referrals();
          } catch (e) { toast(e.message, 'bad'); }
        },
      }),
      blocked ? el('span', { class: 'badge FAILED', text: 'referral stopped' }) : null,
    ]));

    modal({ title: `Referrals by ${name}`, body, wide: true });
  }

  async function userDetail(id) {
    modal({ title: 'Customer', body: el('div', {}, [spinner()]), wide: true });
    let res;
    try { res = await API.user(id); } catch (e) { return toast(e.message, 'bad'); }
    const u = res.user;

    const kv = el('div', { class: 'kv' }, [
      el('div', { class: 'k', text: 'Name' }), el('div', { class: 'v', text: [u.firstName, u.lastName].filter(Boolean).join(' ') || '—' }),
      el('div', { class: 'k', text: 'Username' }), el('div', { class: 'v', text: u.username ? '@' + u.username : '—' }),
      el('div', { class: 'k', text: 'Telegram ID' }), el('div', { class: 'v mono', text: u.telegramId }),
      el('div', { class: 'k', text: 'Balance' }), el('div', { class: 'v', text: money(u.balance) }),
      el('div', { class: 'k', text: 'Total spent' }), el('div', { class: 'v', text: money(u.totalSpent) }),
      el('div', { class: 'k', text: 'Joined' }), el('div', { class: 'v', text: dateTime(u.createdAt) }),
    ]);

    const msgArea = el('textarea', { placeholder: 'Send a direct message to this customer…', style: 'min-height:70px' });
    const balInput = el('input', { type: 'number', step: '0.01', placeholder: 'e.g. 5 or -5', style: 'max-width:140px' });

    const actions = el('div', { class: 'row-flex', style: 'gap:8px;flex-wrap:wrap;margin-top:10px' }, [
      el('button', { class: `btn btn-sm ${u.isBanned ? 'btn-good' : 'btn-danger'}`, html: u.isBanned ? '✓ Unban' : '⛔ Ban', onclick: async () => { try { const r = await API.post(`/users/${u.id}/ban`, { banned: !u.isBanned }); toast(r.isBanned ? 'User banned' : 'User unbanned'); closeModal(); userDetail(u.id); } catch (e) { toast(e.message, 'bad'); } } }),
      balInput,
      el('button', { class: 'btn btn-sm', html: '💰 Adjust balance', onclick: async () => { const delta = parseFloat(balInput.value); if (!isFinite(delta)) return toast('Enter an amount', 'bad'); try { const r = await API.post(`/users/${u.id}/balance`, { delta }); toast(`Balance: ${money(r.balance)}`); closeModal(); userDetail(u.id); } catch (e) { toast(e.message, 'bad'); } } }),
    ]);

    const sendBtn = el('button', { class: 'btn btn-primary btn-sm', html: '📨 Send message', onclick: async () => { const text = msgArea.value.trim(); if (!text) return toast('Type a message', 'bad'); try { const r = await API.post(`/users/${u.id}/message`, { text }); toast(r.ok ? 'Message sent' : (r.error || 'Failed'), r.ok ? 'good' : 'bad'); msgArea.value = ''; } catch (e) { toast(e.message, 'bad'); } } });

    const ordersList = res.orders.length
      ? el('div', { class: 'table-wrap', style: 'margin-top:8px' }, [(() => {
          const t = el('table'); t.appendChild(el('thead', {}, [el('tr', {}, [el('th', { text: 'Order' }), el('th', { text: 'Items' }), el('th', { text: 'Amount' }), el('th', { text: 'Status' })])]));
          const tb = el('tbody');
          for (const o of res.orders) tb.appendChild(el('tr', { style: 'cursor:pointer', onclick: () => orderDetail(o.id) }, [el('td', { class: 'mono', text: o.publicId }), el('td', { class: 't-muted', text: truncate(o.summary, 32) }), el('td', { text: money(o.amount, o.currency) }), el('td', {}, [badge(o.status)])]));
          t.appendChild(tb); return t;
        })()])
      : el('div', { class: 'hint', style: 'margin-top:8px', text: 'No orders yet' });

    const body = el('div', {}, [
      el('div', { class: 'grid cols-2' }, [
        el('div', {}, [el('h3', { style: 'font-family:var(--font-head);margin:0 0 10px', text: 'Profile' }), kv, actions]),
        el('div', {}, [el('h3', { style: 'font-family:var(--font-head);margin:0 0 10px', text: 'Message' }), msgArea, el('div', { style: 'margin-top:8px' }, [sendBtn])]),
      ]),
      el('h3', { style: 'font-family:var(--font-head);margin:18px 0 4px', text: 'Recent Orders' }), ordersList,
    ]);
    modal({ title: (u.username ? '@' + u.username : u.firstName || 'Customer'), body, footer: [el('button', { class: 'btn btn-ghost', text: 'Close', onclick: closeModal })], wide: true });
  }

  // ============================ BROADCAST ============================
  async function broadcast() {
    const textarea = el('textarea', { id: 'bc-text', placeholder: 'Write an announcement… HTML supported: <b>bold</b>, <i>italic</i>, <a href="...">link</a>', style: 'min-height:140px' });
    const sendBtn = el('button', { class: 'btn btn-primary', html: '🚀 Send to all users' });
    const progress = el('div', { class: 'hint', style: 'margin-top:10px' });

    // Audience: everyone, or only users who haven't bought in the last N days.
    const inactiveCheck = el('input', { type: 'checkbox', id: 'bc-inactive' });
    const daysInput = el('input', { type: 'number', min: '1', value: '15', style: 'width:80px' });
    const audienceInfo = el('span', { class: 'hint' });
    const inactiveDays = () => (inactiveCheck.checked ? Math.max(1, Math.floor(Number(daysInput.value) || 15)) : 0);
    const refreshAudience = async () => {
      try { const a = await API.get(`/broadcast/audience?inactiveDays=${inactiveDays()}`); audienceInfo.textContent = `→ ${a.count} users will receive this`; }
      catch { audienceInfo.textContent = ''; }
    };
    inactiveCheck.onchange = refreshAudience;
    daysInput.onchange = refreshAudience;
    refreshAudience();
    const audienceRow = el('div', { class: 'row-flex', style: 'margin-top:12px;gap:8px;align-items:center;flex-wrap:wrap' }, [
      el('label', { class: 'row-flex', style: 'gap:6px;align-items:center' }, [inactiveCheck, el('span', { text: 'Only users who bought nothing in the last' })]),
      daysInput, el('span', { text: 'days' }), audienceInfo,
    ]);

    sendBtn.onclick = async () => {
      const text = textarea.value.trim();
      if (!text) return toast('Write a message first', 'bad');
      const days = inactiveDays();
      if (!(await confirmDialog({ title: 'Send broadcast?', message: days ? `This message will be delivered only to users who bought nothing in the last ${days} days.` : 'This message will be delivered to every non-banned user.', confirmText: 'Send now' }))) return;
      sendBtn.disabled = true;
      try {
        const r = await API.post('/broadcast', { text, inactiveDays: days });
        toast(`Broadcasting to ${r.recipients} users…`);
        pollBroadcast(progress, sendBtn);
      } catch (e) { toast(e.message, 'bad'); sendBtn.disabled = false; }
    };

    const composer = el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: '📣 New Broadcast' })]),
      textarea,
      audienceRow,
      el('div', { class: 'modal-foot', style: 'margin-top:14px' }, [sendBtn]),
      progress,
    ]);

    const histCard = el('div', { class: 'card', style: 'margin-top:18px' }, [el('div', { class: 'card-head' }, [el('h3', { text: 'History' })]), el('div', { id: 'bc-history' }, [spinner()])]);
    mount(el('div', {}, [composer, histCard]));

    try {
      const h = await API.get('/broadcast/history');
      const box = document.getElementById('bc-history'); box.innerHTML = '';
      if (!h.items.length) box.appendChild(emptyState('📭', 'No broadcasts sent yet'));
      else for (const b of h.items) box.appendChild(el('div', { style: 'padding:10px 0;border-bottom:1px solid var(--stroke)' }, [
        el('div', { class: 't-strong', text: truncate(b.text.replace(/<[^>]+>/g, ''), 80) }),
        el('div', { class: 'hint' }, [el('span', { text: `✅ ${b.sentCount} sent · ⛔ ${b.failCount} failed · ${dateTime(b.createdAt)}` })]),
      ]));
    } catch { /* ignore */ }
  }

  async function pollBroadcast(progressEl, btn) {
    const iv = setInterval(async () => {
      try {
        const s = await API.get('/broadcast/status');
        if (s.lastResult) progressEl.innerHTML = `Sending… <b>${s.lastResult.sent}</b>/${s.lastResult.total} · failed ${s.lastResult.failed}`;
        if (!s.inProgress) { clearInterval(iv); btn.disabled = false; if (s.lastResult) { toast(`Broadcast done · ${s.lastResult.sent} delivered`); broadcast(); } }
      } catch { clearInterval(iv); btn.disabled = false; }
    }, 1200);
  }

  // ============================ WEEKLY REWARDS ============================
  async function rewards() {
    loading();
    let d;
    try { d = await API.get('/rewards'); } catch (e) { return mount(errorBox(e)); }
    const c = d.config;
    const medal = (r) => ['🥇', '🥈', '🥉'][r - 1] || `#${r}`;

    // On/off switch — every user is messaged when it changes.
    const toggle = el('input', { type: 'checkbox', id: 'rw-on' });
    toggle.checked = c.enabled;
    toggle.onchange = async () => {
      const want = toggle.checked;
      const ok = await confirmDialog({
        title: want ? 'Turn weekly rewards ON?' : 'Turn weekly rewards OFF?',
        message: want ? 'Every user will get a message announcing the weekly rewards.' : 'Every user will get a message that the weekly rewards are paused.',
        confirmText: want ? 'Turn on' : 'Turn off',
      });
      if (!ok) { toggle.checked = !want; return; }
      try { await API.post('/rewards/toggle', { enabled: want }); toast(want ? 'Weekly rewards ON — announcing to all users' : 'Weekly rewards OFF — announcing to all users'); rewards(); }
      catch (e) { toast(e.message, 'bad'); toggle.checked = !want; }
    };
    const statusCard = el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: '🏆 Weekly top-spender rewards' }), el('label', { class: 'switch' }, [toggle, el('span', { class: 'track' })])]),
      el('div', { class: 'hint', text: `Every Friday at ${c.time} (Asia/Dhaka) the top ${c.amounts.length} spenders who spent at least ${money(c.threshold)} in the past 7 days get wallet credit automatically. Winners get a DM; every user and the channel get an announcement with masked names.` }),
      el('div', { class: 'hint', style: 'margin-top:8px', text: c.enabled ? `✅ ON — next payout: ${d.nextPayout ? dateTime(d.nextPayout) : '—'}` : '⏸ OFF — nothing is paid or posted while this is off.' }),
    ]);

    // Settings
    const thrIn = el('input', { type: 'number', min: '1', step: '1', value: String(c.threshold) });
    const amtIn = el('input', { value: c.amounts.join(','), placeholder: '5,3,2' });
    const timeIn = el('input', { value: c.time, placeholder: '20:00', style: 'width:100px' });
    const saveBtn = el('button', { class: 'btn btn-primary', text: 'Save settings' });
    saveBtn.onclick = async () => {
      saveBtn.disabled = true;
      try { await API.put('/rewards/config', { threshold: Number(thrIn.value), amounts: amtIn.value, time: timeIn.value.trim() }); toast('Saved'); rewards(); }
      catch (e) { toast(e.message, 'bad'); saveBtn.disabled = false; }
    };
    const settingsCard = el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: '⚙️ Settings' })]),
      el('div', { class: 'form-grid' }, [
        field('Minimum spend in the week (USD)', '', false),
        field('Rewards for 1st, 2nd, 3rd… (USD, comma separated)', '', false),
        field('Payout time every Friday (Dhaka, 24h)', '', false),
      ]),
    ]);
    const grid = settingsCard.querySelector('.form-grid');
    const fields = grid.querySelectorAll('.field');
    fields[0].appendChild(thrIn); fields[1].appendChild(amtIn); fields[2].appendChild(timeIn);
    settingsCard.appendChild(el('div', { style: 'margin-top:12px' }, [saveBtn]));
    settingsCard.appendChild(el('div', { class: 'hint', style: 'margin-top:8px', text: 'Only delivered shop purchases count (wallet top-ups and reseller-API orders are excluded). Admins and banned users never win.' }));

    // Live standings
    const standRows = d.standings.length
      ? d.standings.map((r) => el('tr', {}, [
          el('td', { text: medal(r.rank) }), el('td', { class: 't-strong', text: r.name }), el('td', { class: 'mono', text: r.telegramId }),
          el('td', { text: money(r.spent) }),
          el('td', {}, [r.qualified ? el('span', { class: 'badge DELIVERED', text: r.reward > 0 ? `wins ${money(r.reward)}` : 'qualified' }) : el('span', { class: 't-muted', text: `needs ${money(c.threshold - r.spent)} more` })]),
        ]))
      : [el('tr', {}, [el('td', { colspan: '5', class: 't-muted', text: 'No purchases yet this week.' })])];
    const standCard = el('div', { class: 'card', style: 'margin-top:18px' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: '📈 This week so far' }), el('div', { class: 'sub', text: `since ${dateTime(d.windowFrom)}` })]),
      el('div', { class: 'table-wrap' }, [el('table', {}, [
        el('thead', {}, [el('tr', {}, ['', 'Customer', 'Telegram ID', 'Spent', 'Status'].map((h) => el('th', { text: h })))]),
        el('tbody', {}, standRows),
      ])]),
    ]);

    // History
    const histRows = d.history.length
      ? d.history.map((h) => el('tr', {}, [
          el('td', { text: h.weekKey }), el('td', { text: medal(h.rank) }), el('td', { class: 't-strong', text: h.name }),
          el('td', { text: money(h.spent) }), el('td', { class: 't-strong', text: money(h.reward) }),
        ]))
      : [el('tr', {}, [el('td', { colspan: '5', class: 't-muted', text: 'No rewards paid yet.' })])];
    const histCard = el('div', { class: 'card', style: 'margin-top:18px' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: '🧾 Past winners' })]),
      el('div', { class: 'table-wrap' }, [el('table', {}, [
        el('thead', {}, [el('tr', {}, ['Friday', 'Rank', 'Winner', 'Spent', 'Reward'].map((h) => el('th', { text: h })))]),
        el('tbody', {}, histRows),
      ])]),
    ]);

    mount(el('div', {}, [statusCard, el('div', { style: 'margin-top:18px' }, [settingsCard]), standCard, histCard]));
  }

  // ============================ SETTINGS ============================
  async function settings() {
    loading();
    let data;
    try { data = await API.settings(); } catch (e) { return mount(errorBox(e)); }
    const s = data.settings; const rt = data.runtime;

    const health = el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: '🩺 System Health' })]),
      el('div', { class: 'kv' }, [
        el('div', { class: 'k', text: 'Bot' }), el('div', { class: 'v' }, [healthPill(rt.botConfigured)]),
        el('div', { class: 'k', text: 'Cryptomus' }), el('div', { class: 'v' }, [healthPill(rt.cryptomusConfigured)]),
        el('div', { class: 'k', text: 'NOWPayments' }), el('div', { class: 'v' }, [healthPill(rt.nowpaymentsConfigured)]),
        el('div', { class: 'k', text: 'EPS (BDT)' }), el('div', { class: 'v' }, [healthPill(rt.epsConfigured)]),
        el('div', { class: 'k', text: 'Environment' }), el('div', { class: 'v', text: rt.env }),
        el('div', { class: 'k', text: 'Currency' }), el('div', { class: 'v', text: rt.currency }),
        el('div', { class: 'k', text: 'Poll interval' }), el('div', { class: 'v', text: rt.pollIntervalSec + 's' }),
        el('div', { class: 'k', text: 'Order expiry' }), el('div', { class: 'v', text: rt.orderExpiryMin + ' min' }),
        el('div', { class: 'k', text: 'Admin IDs' }), el('div', { class: 'v mono', text: (rt.adminTelegramIds || []).join(', ') || '—' }),
      ]),
      rt.missing?.length ? el('div', { class: 'toast bad', style: 'margin-top:12px' }, [el('span', { class: 'tc', text: '⚠️' }), el('div', { text: 'Missing env: ' + rt.missing.join(', ') })]) : null,
      el('div', { class: 'field', style: 'margin-top:14px' }, [el('span', { text: 'Cryptomus webhook URL (set in Cryptomus dashboard)' }),
        el('div', { class: 'row-flex' }, [el('input', { value: rt.webhookUrl, readonly: true, class: 'mono' }), el('button', { class: 'btn btn-sm', text: 'Copy', onclick: () => copy(rt.webhookUrl) })])]),
    ]);

    const f = (key, label, multi) => field(label, multi
      ? `<textarea id="s-${key}">${esc(s[key] || '')}</textarea>`
      : `<input id="s-${key}" value="${esc(s[key] || '')}" />`, true);

    const maint = s.maintenance_mode === 'true';
    const content = el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: '✏️ Bot Content & Messages' }), el('div', { class: 'sub', text: 'Use {shop_name} as a placeholder' })]),
      el('div', { class: 'form-grid' }, [
        field('Shop name', `<input id="s-shop_name" value="${esc(s.shop_name || '')}" />`),
        field('Maintenance mode', `<label class="switch"><input type="checkbox" id="s-maintenance_mode" ${maint ? 'checked' : ''}/><span class="track"></span></label>`),
        // Off hides the Crypto (Cryptomus) buttons in the bot; open invoices still confirm.
        field('Crypto payment (Cryptomus)', `<label class="switch"><input type="checkbox" id="s-cryptomus_enabled" ${s.cryptomus_enabled !== 'false' ? 'checked' : ''}/><span class="track"></span></label>`),
        field('Crypto payment (NOWPayments)', `<label class="switch"><input type="checkbox" id="s-nowpayments_enabled" ${s.nowpayments_enabled !== 'false' ? 'checked' : ''}/><span class="track"></span></label>`),
        field('EPS payment (bKash / Nagad / Card)', `<label class="switch"><input type="checkbox" id="s-eps_enabled" ${s.eps_enabled !== 'false' ? 'checked' : ''}/><span class="track"></span></label>`),
        field('EPS rate: 1 USDT = ? BDT', `<input id="s-eps_bdt_rate" type="number" min="1" step="0.01" placeholder="${esc(String(rt.epsDefaultRate || 128))}" value="${esc(s.eps_bdt_rate || '')}" />`),
        f('welcome_message', 'Welcome message', true),
        f('shop_intro', 'Shop intro', true),
        f('order_paid_message', 'Payment confirmed message', true),
        f('support_text', 'Support text', true),
        f('faq_text', 'FAQ text', true),
        f('maintenance_text', 'Maintenance message', true),
      ]),
    ]);

    const saveBtn = el('button', { class: 'btn btn-primary', html: '💾 Save settings' });
    saveBtn.onclick = async () => {
      const keys = ['shop_name', 'welcome_message', 'shop_intro', 'order_paid_message', 'support_text', 'faq_text', 'maintenance_text'];
      const payload = {};
      for (const k of keys) { const elx = document.getElementById(`s-${k}`); if (elx) payload[k] = elx.value; }
      payload.maintenance_mode = document.getElementById('s-maintenance_mode').checked ? 'true' : 'false';
      payload.cryptomus_enabled = document.getElementById('s-cryptomus_enabled').checked ? 'true' : 'false';
      payload.nowpayments_enabled = document.getElementById('s-nowpayments_enabled').checked ? 'true' : 'false';
      payload.eps_enabled = document.getElementById('s-eps_enabled').checked ? 'true' : 'false';
      const rate = document.getElementById('s-eps_bdt_rate').value.trim();
      if (rate && !(parseFloat(rate) > 0)) { toast('EPS rate must be a positive number', 'bad'); return; }
      payload.eps_bdt_rate = rate;
      saveBtn.disabled = true;
      try { await API.put('/settings', { settings: payload }); toast('Settings saved'); document.getElementById('brand-name').textContent = payload.shop_name || 'Shop Control'; }
      catch (e) { toast(e.message, 'bad'); }
      saveBtn.disabled = false;
    };

    mount(el('div', {}, [el('div', { class: 'grid cols-2' }, [content, health]), el('div', { class: 'modal-foot', style: 'margin-top:18px' }, [saveBtn])]));
  }

  // ============================ CHANNEL ============================
  const POST_KIND = { daily_stock: '📦 Today Stock', new_product: '🆕 New product', product: '🛍 Product', price_update: '💲 Price update', sold_out: '❌ Sold out', custom: '✏️ Custom', test: '🧪 Test', inline_stock: '💎 Today Stock (inline)' };
  const POST_BADGE = { sent: 'DELIVERED', failed: 'FAILED', pending: 'PENDING', skipped: 'EXPIRED', unknown: 'EXPIRED', deleted: 'CANCELLED' };

  // Which shops are ticked on the Channel page: "main" and/or brand ids.
  let channelTargets = new Set(['main']);

  async function channel() {
    loading();
    let d, prods;
    try { [d, prods] = await Promise.all([API.get('/channel'), API.get('/channel/products')]); } catch (e) { return mount(errorBox(e)); }
    const s = d.settings; const st = d.status;
    const f = (id) => document.getElementById(id);
    const run = async (btn, fn) => { btn.disabled = true; try { await fn(); } catch (e) { toast(e.message, 'bad'); } btn.disabled = false; };

    // ---------- post to (brand ticks) ----------
    const brands = d.brands || [];
    const shops = [
      { key: 'main', name: d.shopName || 'Main shop', channelId: s.channel_id, username: st.botUsername, running: true },
      ...brands.map((b) => ({ key: String(b.id), ...b })),
    ];
    // A brand without a channel or a running bot can't be posted to.
    const ready = (t) => t.key === 'main' || Boolean(t.channelId && t.running);
    channelTargets = new Set(shops.filter((t) => channelTargets.has(t.key) && ready(t)).map((t) => t.key));
    const ticked = () => shops.filter((t) => channelTargets.has(t.key));
    const tickedNames = () => ticked().map((t) => t.name).join(', ');
    const targetHint = el('div', { class: 'hint', style: 'margin-top:10px' });
    const renderTargets = () => {
      shops.forEach((t) => { const c = f(`ch-to-${t.key}`); if (c) c.checked = channelTargets.has(t.key); });
      targetHint.textContent = channelTargets.size ? `Manual posts go to: ${tickedNames()}` : '⚠️ Nothing is ticked. Tick at least one brand to post.';
    };
    const targetRow = (t) => el('div', { class: 'row-flex', style: 'padding:10px 0;border-top:1px solid rgba(128,128,128,.2);flex-wrap:wrap' }, [
      el('label', { class: 'row-flex', style: `flex:1;min-width:200px;${ready(t) ? 'cursor:pointer' : 'opacity:.6'}` }, [
        el('input', {
          type: 'checkbox', id: `ch-to-${t.key}`, style: 'width:18px;height:18px;flex:none', disabled: ready(t) ? null : 'disabled',
          onchange: (e) => { if (e.target.checked) channelTargets.add(t.key); else channelTargets.delete(t.key); renderTargets(); },
        }),
        el('div', {}, [
          el('div', { class: 't-strong', text: t.name }),
          el('div', { class: 't-muted', style: 'font-size:12px', text: [t.username ? `@${t.username}` : null, t.channelId ? `channel ${t.channelId}` : 'no channel set', t.running ? null : 'bot is not running'].filter(Boolean).join(' · ') }),
        ]),
      ]),
      t.key === 'main' ? null : el('button', { class: 'btn btn-sm', text: t.channelId ? '✎ Change channel' : '＋ Set channel', onclick: () => brandChannelModal(t) }),
    ]);
    const targetsCard = brands.length ? el('div', { class: 'card', style: 'margin-bottom:18px' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: '📢 Post to' }), el('div', { class: 'sub', text: 'Tick the brands your manual posts go to' })]),
      ...shops.map(targetRow),
      targetHint,
    ]) : null;

    function brandChannelModal(t) {
      const out = el('div', { style: 'margin-top:10px' });
      const show = (r) => out.replaceChildren(el('div', { class: `toast ${r.ok && r.canPost ? 'good' : 'bad'}` }, [
        el('span', { class: 'tc', text: r.ok && r.canPost ? '✅' : '⚠️' }),
        el('div', { text: !r.ok ? r.error : r.canPost ? `${r.title}: @${t.username} can post here` : r.hint }),
      ]));
      const val = () => f('ch-brand-id').value.trim();
      const test = el('button', { class: 'btn', text: '🔌 Test connection' });
      test.onclick = () => run(test, async () => show(await API.post(`/channel/brands/${t.id}/test`, { channel_id: val() })));
      const save = el('button', { class: 'btn btn-primary', text: 'Save' });
      save.onclick = () => run(save, async () => {
        await API.put(`/channel/brands/${t.id}`, { channel_id: val() });
        closeModal(); toast(`${t.name} channel saved`); channel();
      });
      modal({
        title: `${t.name} channel`,
        subtitle: `First add @${t.username} to this channel as an administrator with “Post messages”.`,
        body: el('div', {}, [field('Channel (@username, t.me link or -100… id)', `<input id="ch-brand-id" class="mono" value="${esc(t.channelId || '')}" placeholder="@mychannel" />`, true), out]),
        footer: [el('button', { class: 'btn btn-ghost', text: 'Cancel', onclick: closeModal }), test, save],
      });
    }

    // Post to every ticked shop. True when all of them worked. Otherwise only
    // the failed ones stay ticked, so pressing Post again can't post twice.
    const postTo = async (path, payload, done) => {
      if (!channelTargets.size) { toast('Tick at least one brand to post to', 'bad'); return false; }
      const r = await API.post(path, { ...payload, targets: [...channelTargets] });
      const good = r.results.filter((x) => x.ok), bad = r.results.filter((x) => !x.ok);
      if (good.length) toast(`${done}: ${good.map((x) => x.name).join(', ')}`);
      bad.forEach((x) => toast(`${x.name}: ${x.error}`, 'bad'));
      if (bad.length && good.length) { channelTargets = new Set(bad.map((x) => x.target)); renderTargets(); }
      return !bad.length;
    };

    // ---------- settings ----------
    const sw = (id, on) => `<label class="switch"><input type="checkbox" id="${id}" ${on ? 'checked' : ''}/><span class="track"></span></label>`;
    const testOut = el('div', { style: 'margin-top:10px' });
    const testBtn = el('button', { class: 'btn btn-sm', text: '🔌 Test connection' });
    testBtn.onclick = () => run(testBtn, async () => {
      testOut.innerHTML = '';
      const r = await API.post('/channel/test', { channel_id: f('ch-id').value });
      testOut.appendChild(r.ok
        ? el('div', { class: `toast ${r.canPost ? 'good' : 'bad'}` }, [el('span', { class: 'tc', text: r.canPost ? '✅' : '⚠️' }), el('div', {}, [
            el('div', { class: 't-strong', text: `${r.title} (${r.type})` }),
            el('div', { class: 'mono', style: 'font-size:12px', text: `${r.username ? '@' + r.username + ' · ' : ''}id ${r.chatId} · bot is ${r.botStatus}${r.canPost ? ' · can post' : ''}${r.canDelete ? ' · can delete' : ''}` }),
            r.hint ? el('div', { text: r.hint }) : null,
          ])])
        : el('div', { class: 'toast bad' }, [el('span', { class: 'tc', text: '⛔' }), el('div', { text: r.error })]));
    });
    const saveBtn = el('button', { class: 'btn btn-primary', html: '💾 Save settings' });
    saveBtn.onclick = () => run(saveBtn, async () => {
      await API.put('/channel/settings', {
        channel_id: f('ch-id').value.trim(),
        channel_daily_enabled: f('ch-daily').checked,
        channel_daily_time: f('ch-time').value,
        channel_daily_show_soldout: f('ch-soldout').checked,
        channel_new_enabled: f('ch-new').checked,
        channel_daily_header: f('ch-header').value,
        channel_footer: f('ch-footer').value,
      });
      toast('Channel settings saved'); channel();
    });
    const testMsgBtn = el('button', { class: 'btn btn-sm', text: '✉️ Send test message' });
    testMsgBtn.onclick = () => run(testMsgBtn, async () => { await API.post('/channel/test-message'); toast('Test message posted to the channel'); channel(); });

    const settingsCard = el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: brands.length ? `⚙️ ${d.shopName || 'Main shop'} channel settings` : '⚙️ Channel settings' }), el('div', { class: 'sub', text: `Times are ${st.timezone} (now ${String(Math.floor(st.now.minutes / 60)).padStart(2, '0')}:${String(st.now.minutes % 60).padStart(2, '0')})` })]),
      el('div', { class: 'form-grid' }, [
        field('Channel (@username, t.me link or -100… id)', `<input id="ch-id" class="mono" value="${esc(s.channel_id)}" placeholder="@mychannel" />`, true),
      ]),
      el('div', { class: 'row-flex', style: 'gap:8px;margin-top:8px;flex-wrap:wrap' }, [testBtn, testMsgBtn]),
      testOut,
      el('div', { class: 'hint', style: 'margin-top:8px', text: `Add your bot${st.botUsername ? ' @' + st.botUsername : ''} to the channel as an administrator with “Post messages” (and “Delete messages” to remove posts from here).` }),
      el('div', { class: 'form-grid', style: 'margin-top:14px' }, [
        field('📦 Daily Today Stock', sw('ch-daily', s.channel_daily_enabled === 'true')),
        field('Post time (24h)', `<input id="ch-time" type="time" value="${esc(s.channel_daily_time || '10:00')}" />`),
        field('🆕 Auto-post new products', sw('ch-new', s.channel_new_enabled === 'true')),
        field('Show sold-out items in Today Stock', sw('ch-soldout', s.channel_daily_show_soldout === 'true')),
        field('Today Stock header (HTML, {shop_name} = your shop name)',`<textarea id="ch-header" style="min-height:60px">${esc(s.channel_daily_header)}</textarea>`, true),
        field('Footer for stock & new-product lists (HTML)', `<textarea id="ch-footer" style="min-height:60px">${esc(s.channel_footer)}</textarea>`, true),
      ]),
      el('div', { class: 'kv', style: 'margin-top:12px' }, [
        el('div', { class: 'k', text: "Today's post" }), el('div', { class: 'v' }, [el('span', { class: `badge ${POST_BADGE[st.todayStatus] || (st.todayStatus === 'scheduled' ? 'PENDING' : 'EXPIRED')}`, text: st.todayStatus })]),
        st.todayError ? el('div', { class: 'k', text: 'Reason' }) : null, st.todayError ? el('div', { class: 'v', text: st.todayError }) : null,
      ]),
      el('div', { class: 'modal-foot', style: 'margin-top:12px' }, [saveBtn]),
    ]);

    // ---------- manual posting ----------
    const prodOptions = prods.products.map((p) => `<option value="${p.id}">${esc(`${p.emoji} ${p.name} — ${money(p.price)} · ${p.stock == null ? '♾️' : p.stock + ' left'}${p.isActive ? '' : ' (hidden)'}`)}</option>`).join('');
    const dailyBtn = el('button', { class: 'btn btn-primary', html: '📦 Post Today Stock now' });
    dailyBtn.onclick = () => run(dailyBtn, async () => {
      if (!channelTargets.size) return toast('Tick at least one brand to post to', 'bad');
      if (!(await confirmDialog({ title: 'Post Today Stock now?', message: `This posts the current stock list now to: ${tickedNames()}. The automatic post still runs at its time.`, confirmText: 'Post' }))) return;
      if (await postTo('/channel/post/daily', {}, 'Today Stock posted')) channel();
    });
    const previewBtn = el('button', { class: 'btn', text: '👁 Preview' });
    previewBtn.onclick = () => run(previewBtn, async () => {
      const list = ticked();
      if (!list.length) return toast('Tick at least one brand to preview', 'bad');
      const previews = await Promise.all(list.map((t) => API.get(`/channel/preview/daily?target=${t.key}`)));
      modal({ title: 'Today Stock preview', subtitle: 'Formatting shown as plain text', body: el('div', { style: 'max-height:60vh;overflow:auto' }, previews.flatMap((r, i) => [
        el('div', { class: 't-strong', style: 'margin:10px 0 6px', text: `${list[i].name} · ${r.count} products` }),
        el('pre', { style: 'white-space:pre-wrap;font-size:13px', text: r.text.replace(/<[^>]+>/g, '') }),
      ])), footer: [el('button', { class: 'btn', text: 'Close', onclick: closeModal })], wide: true });
    });

    const typeSel = `<select id="ch-ptype"><option value="product">🛍 Product post</option><option value="price_update">💲 Price update</option><option value="sold_out">❌ Sold-out announcement</option></select>`;
    const prodBtn = el('button', { class: 'btn btn-primary', text: 'Post to channel' });
    prodBtn.onclick = () => run(prodBtn, async () => {
      const type = f('ch-ptype').value;
      if (await postTo('/channel/post/product', { productId: Number(f('ch-prod').value), type, oldPrice: f('ch-old').value }, 'Posted')) channel();
    });

    // ---------- custom message: easy formatting + live preview ----------
    // Same rules as formatAnnouncement() on the server: **bold**, ">" lines → quote box.
    const fmtAnnouncement = (text) => {
      const out = []; let quote = [];
      const flush = () => { if (quote.length) { out.push(`<blockquote>${quote.join('\n')}</blockquote>`); quote = []; } };
      for (const line of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
        const m = /^\s*>\s?(.*)$/.exec(line);
        if (m) quote.push(m[1]); else { flush(); out.push(line); }
      }
      flush();
      return out.join('\n').replace(/\*\*([^*\n][^\n]*?)\*\*/g, '<b>$1</b>');
    };
    const ANN_TEMPLATE = [
      '🎁 **YOUR TITLE HERE**',
      '',
      'Hello everyone,',
      '',
      '🛍 **Main news** in one or two short sentences.',
      '',
      '> ✅ First benefit',
      '> ⚡ Second benefit',
      '> 💰 Third benefit',
      '',
      '💰 **How it works:** explain it simply.',
      '',
      '⚡ **Order now:** tap a button below.',
      '',
      'ℹ️ Extra note or price info.',
      '',
      '💬 Questions: @yoursupport',
    ].join('\n');

    // Telegram-like preview. Only Telegram's own tags are kept; everything else shows as text.
    const OK_TAGS = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'INS', 'S', 'DEL', 'STRIKE', 'A', 'BLOCKQUOTE', 'CODE', 'PRE', 'TG-EMOJI', 'TG-SPOILER']);
    const STYLE = { BLOCKQUOTE: 'display:block;border-left:3px solid #4caf50;background:rgba(76,175,80,.14);padding:6px 10px;border-radius:6px;margin:0', A: 'color:#6ab3f3', CODE: 'font-family:monospace' };
    const copySafe = (src, dst) => {
      for (const n of Array.from(src.childNodes)) {
        if (n.nodeType === 3) { dst.appendChild(document.createTextNode(n.textContent)); continue; }
        if (n.nodeType !== 1) continue;
        if (!OK_TAGS.has(n.tagName)) { copySafe(n, dst); continue; }
        const tag = n.tagName === 'TG-EMOJI' || n.tagName === 'TG-SPOILER' ? 'span' : n.tagName.toLowerCase();
        const e = document.createElement(tag);
        if (STYLE[n.tagName]) e.setAttribute('style', STYLE[n.tagName]);
        copySafe(n, e); dst.appendChild(e);
      }
    };
    const previewBox = el('div', { style: 'white-space:pre-wrap;background:#212d3b;color:#fff;border-radius:12px;padding:12px 14px;font-size:14px;line-height:1.45;min-height:40px' });
    const previewBtns = el('div', { style: 'display:flex;gap:6px;margin-top:6px' });
    const renderPreview = () => {
      const tpl = document.createElement('template');
      tpl.innerHTML = fmtAnnouncement(f('ch-text').value.trim()) || '<i>Preview appears here…</i>';
      previewBox.replaceChildren(); copySafe(tpl.content, previewBox);
      const labels = [];
      if (f('ch-shopbtn')?.checked) labels.push('🤖 Order Now');
      if (f('ch-webbtn')?.checked) labels.push('🌐 Website');
      previewBtns.replaceChildren(...labels.map((t) => el('div', { text: t, style: 'flex:1;text-align:center;background:#2b5278;color:#fff;border-radius:8px;padding:8px 4px;font-size:13px' })));
    };
    const edit = (fn) => { const ta = f('ch-text'); fn(ta); ta.focus(); renderPreview(); };
    const boldBtn = el('button', { class: 'btn btn-ghost', type: 'button', html: '<b>B</b> Bold' });
    boldBtn.onclick = () => edit((ta) => {
      const a = ta.selectionStart, b = ta.selectionEnd, sel = ta.value.slice(a, b) || 'bold text';
      ta.setRangeText(`**${sel}**`, a, b, 'end');
    });
    const quoteBtn = el('button', { class: 'btn btn-ghost', type: 'button', text: '❝ Quote box' });
    quoteBtn.onclick = () => edit((ta) => {
      const v = ta.value; const a = v.lastIndexOf('\n', ta.selectionStart - 1) + 1;
      let b = v.indexOf('\n', Math.max(ta.selectionEnd - 1, a)); if (b === -1) b = v.length;
      const block = v.slice(a, b) || 'Your line';
      ta.setRangeText(block.split('\n').map((l) => (/^\s*>/.test(l) ? l : `> ${l}`)).join('\n'), a, b, 'end');
    });
    const tplBtn = el('button', { class: 'btn btn-ghost', type: 'button', text: '📋 Template' });
    tplBtn.onclick = () => edit((ta) => {
      if (ta.value.trim() && !window.confirm('Replace your text with the template?')) return;
      ta.value = ANN_TEMPLATE;
    });

    const customBtn = el('button', { class: 'btn btn-primary', text: 'Post message' });
    customBtn.onclick = () => run(customBtn, async () => {
      const text = f('ch-text').value.trim();
      if (!text) return toast('Write a message first', 'bad');
      const ok = await postTo('/channel/post/custom', {
        text, shopButton: f('ch-shopbtn').checked, websiteButton: f('ch-webbtn').checked, websiteUrl: f('ch-wurl').value.trim(),
        buttonText: f('ch-btext').value.trim(), buttonUrl: f('ch-burl').value.trim(),
      }, 'Message posted');
      if (ok) channel();
    });

    const manualCard = el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: '📤 Post manually' })]),
      el('div', { class: 'row-flex', style: 'gap:8px;flex-wrap:wrap' }, [dailyBtn, previewBtn]),
      el('h3', { style: 'font-family:var(--font-head);margin:18px 0 8px;font-size:15px', text: 'Product post' }),
      prods.products.length
        ? el('div', { class: 'form-grid' }, [
            field('Product', `<select id="ch-prod">${prodOptions}</select>`, true),
            field('Type', typeSel),
            field('Old price (optional, for price updates)', `<input id="ch-old" type="number" step="0.01" placeholder="e.g. 1.50" />`),
          ])
        : emptyState('🏷️', 'No products yet'),
      prods.products.length ? el('div', { style: 'margin-top:8px' }, [prodBtn]) : null,
      el('h3', { style: 'font-family:var(--font-head);margin:18px 0 8px;font-size:15px', text: 'Custom message' }),
      el('div', { class: 'row-flex', style: 'gap:6px;flex-wrap:wrap;margin-bottom:6px' }, [boldBtn, quoteBtn, tplBtn]),
      el('textarea', { id: 'ch-text', oninput: renderPreview, placeholder: 'Announcement…  **bold**  ·  start a line with > for a quote box  ·  HTML also works', style: 'min-height:160px' }),
      el('div', { class: 'hint', style: 'margin:6px 0 4px', text: 'Preview (premium emoji show after posting)' }),
      previewBox, previewBtns,
      el('div', { class: 'form-grid', style: 'margin-top:8px' }, [
        field('Add “🤖 Order Now” (bot) button', sw('ch-shopbtn', true)),
        field('Add “🌐 Website” button', sw('ch-webbtn', true)),
        field(brands.length ? `${esc(d.shopName || 'Main shop')} website link (each brand uses its own website)` : 'Website link', `<input id="ch-wurl" placeholder="https://reseller.pixelsub.shop" value="${String(s.channel_website_url || 'https://reseller.pixelsub.shop').replace(/"/g, '&quot;')}" />`, true),
        field('Extra button text (optional)', `<input id="ch-btext" placeholder="e.g. Join group" />`),
        field('Extra button link', `<input id="ch-burl" placeholder="https://…" />`, true),
      ]),
      el('div', { style: 'margin-top:8px' }, [customBtn]),
    ]);

    // ---------- history ----------
    const histBody = d.posts.length
      ? el('div', { class: 'table-wrap' }, [(() => {
          const t = el('table');
          t.appendChild(el('thead', {}, [el('tr', {}, ['When', 'Type', ...(brands.length ? ['Brand'] : []), 'Product', 'Status', 'By', ''].map((h) => el('th', { text: h })))]));
          t.appendChild(el('tbody', {}, d.posts.map((p) => {
            const firstMsg = (p.messageIds || '').split(',').filter(Boolean)[0];
            const chUser = (p.chatId || '').startsWith('@') ? p.chatId.slice(1) : null;
            const actions = [];
            if (firstMsg && chUser) actions.push(el('a', { class: 'btn btn-sm', href: `https://t.me/${chUser}/${firstMsg}`, target: '_blank', rel: 'noopener', text: 'Open' }));
            if (p.status === 'sent' && firstMsg) actions.push(el('button', { class: 'btn btn-sm btn-danger', text: 'Delete', onclick: async (e) => {
              if (!(await confirmDialog({ title: 'Delete this post from the channel?', message: p.preview.replace(/<[^>]+>/g, '').slice(0, 160), confirmText: 'Delete', danger: true }))) return;
              await run(e.target, async () => { await API.post(`/channel/posts/${p.id}/delete`); toast('Deleted from channel'); channel(); });
            } }));
            return el('tr', {}, [
              el('td', { class: 't-muted', text: dateTime(p.createdAt) }),
              el('td', { text: POST_KIND[p.kind] || p.kind }),
              brands.length ? el('td', { text: p.brandName }) : null,
              el('td', { text: p.productName || '—' }),
              el('td', {}, [el('span', { class: `badge ${POST_BADGE[p.status] || 'PENDING'}`, text: p.status }), p.error ? el('div', { class: 't-muted', style: 'font-size:11px;max-width:260px', text: p.error }) : null]),
              el('td', { class: 't-muted', text: p.createdBy }),
              el('td', {}, [el('div', { class: 'row-flex', style: 'gap:6px' }, actions)]),
            ]);
          })));
          return t;
        })()])
      : emptyState('📭', 'Nothing posted yet');

    mount(el('div', {}, [
      targetsCard,
      el('div', { class: 'grid cols-2' }, [settingsCard, manualCard]),
      el('div', { class: 'card', style: 'margin-top:18px' }, [el('div', { class: 'card-head' }, [el('h3', { text: '🗂 Post history' }), el('div', { class: 'sub', text: 'Last 40 posts' })]), histBody]),
    ]));
    ['ch-shopbtn', 'ch-webbtn'].forEach((id) => f(id)?.addEventListener('change', renderPreview));
    renderPreview();
    renderTargets();
  }

  // ============================ SUPPLIERS ============================
  const fmtNum = (n, cur) => (n == null ? '—' : `${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${cur || ''}`.trim());

  async function suppliers() {
    loading();
    let d;
    try { d = await API.get('/suppliers'); } catch (e) { return mount(errorBox(e)); }

    const head = el('div', { class: 'toolbar' }, [
      el('div', { class: 'hint grow', text: 'Sell your suppliers’ products with live stock. Prices = supplier price ÷ rate + your markup, updated automatically every minute. When a customer buys, the bot orders from the supplier and delivers instantly.' }),
      el('button', { class: 'btn btn-primary', html: '＋ Add supplier', onclick: () => supplierModal(null, d) }),
    ]);

    const body = d.suppliers.length
      ? el('div', { class: 'grid cols-2' }, d.suppliers.map((s) => {
          const act = (label, cls, fn) => el('button', { class: `btn btn-sm ${cls}`, html: label, onclick: async (e) => { const b = e.currentTarget; b.disabled = true; try { await fn(); } catch (err) { toast(err.message, 'bad'); } b.disabled = false; } });
          return el('div', { class: 'card' + (s.isActive ? '' : ' dim') }, [
            el('div', { class: 'card-head' }, [
              el('h3', { text: `🚚 ${s.name}` }),
              el('span', { class: `badge ${s.isActive ? (s.lastSyncError ? 'FAILED' : 'DELIVERED') : 'CANCELLED'}`, text: !s.isActive ? 'disabled' : s.lastSyncError ? 'sync error' : 'connected' }),
            ]),
            el('div', { class: 'kv' }, [
              el('div', { class: 'k', text: 'Type' }), el('div', { class: 'v', text: s.typeLabel }),
              el('div', { class: 'k', text: 'Balance there' }), el('div', { class: 'v t-strong', text: fmtNum(s.balance, s.currency) }),
              el('div', { class: 'k', text: 'Rate' }), el('div', { class: 'v', text: `1 ${d.shopCurrency} = ${fmtNum(s.rate, s.currency)}` }),
              el('div', { class: 'k', text: 'Markup' }), el('div', { class: 'v', text: `+${s.markupPct}%` }),
              el('div', { class: 'k', text: 'Products' }), el('div', { class: 'v', text: `${s.selling} in my shop · ${s.products} available` }),
              el('div', { class: 'k', text: 'API key' }), el('div', { class: 'v mono', text: s.keyHint ? '••••' + s.keyHint : '—' }),
              el('div', { class: 'k', text: 'Last sync' }), el('div', { class: 'v', text: s.lastSyncAt ? timeAgo(s.lastSyncAt) : 'never' }),
            ]),
            s.lastSyncError ? el('div', { class: 'toast bad', style: 'margin-top:10px' }, [el('span', { class: 'tc', text: '⚠️' }), el('div', { class: 'mono', style: 'font-size:12px', text: s.lastSyncError })]) : null,
            el('div', { class: 'row-flex', style: 'gap:6px;flex-wrap:wrap;margin-top:12px' }, [
              act('🛍️ Products', 'btn-primary', async () => supplierProducts(s.id)),
              act('🔄 Sync now', '', async () => { const r = await API.post(`/suppliers/${s.id}/sync`); toast(`Synced: ${r.result.variants} products (${r.result.created} new, ${r.result.updated} updated)`); suppliers(); }),
              act('🧪 Test', '', async () => supplierTest(s)),
              act('✎ Edit', '', async () => supplierModal(s, d)),
              act(s.isActive ? 'Disable' : 'Enable', '', async () => { await API.put(`/suppliers/${s.id}`, { isActive: !s.isActive }); toast(s.isActive ? 'Supplier disabled — its products are hidden' : 'Supplier enabled'); suppliers(); }),
              act('🗑', 'btn-danger', async () => {
                if (!(await confirmDialog({ title: 'Delete supplier?', message: `“${s.name}” will be removed and its ${s.products} products hidden. Order history is kept.`, confirmText: 'Delete', danger: true }))) return;
                await API.del(`/suppliers/${s.id}`); toast('Supplier deleted'); suppliers();
              }),
            ]),
          ]);
        }))
      : el('div', { class: 'card' }, [emptyState('🚚', 'No suppliers yet. Add one with its API key to import products with live stock.')]);

    mount(el('div', {}, [head, el('div', { style: 'margin-top:14px' }, [body])]));
  }

  function supplierModal(s, d) {
    const isNew = !s;
    const types = d.types || [];
    const t0 = types.find((t) => t.type === (s?.type || 'tokopremium')) || types[0];
    const f = (id) => document.getElementById(id);
    const body = el('div', { class: 'form-grid' }, [
      field('Supplier name', `<input id="sp-name" value="${esc(s?.name || '')}" placeholder="e.g. TokoPremium" />`),
      field('API type', `<select id="sp-type">${types.map((t) => `<option value="${t.type}" ${t.type === t0.type ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}</select>`),
      field('API base URL', `<input id="sp-url" class="mono" value="${esc(s?.baseUrl || t0.defaultBaseUrl)}" />`, true),
      field(isNew ? 'API key' : `API key (leave empty to keep ••••${esc(s.keyHint || '')})`, `<input id="sp-key" type="password" autocomplete="off" class="mono" placeholder="tpk_…" />`, true),
      field('Supplier currency', `<input id="sp-cur" value="${esc(s?.currency || t0.defaultCurrency)}" />`),
      field(`Rate: 1 ${d.shopCurrency} = ? supplier currency`, `<input id="sp-rate" type="number" step="0.0001" value="${s ? s.rate : (t0.defaultCurrency === d.shopCurrency ? 1 : '')}" placeholder="e.g. 16500" />`),
      field('Markup % (your profit)', `<input id="sp-markup" type="number" step="0.1" value="${s ? s.markupPct : 20}" />`),
    ]);
    const preview = el('div', { class: 'hint', style: 'margin-top:10px' });
    const updatePreview = () => {
      const rate = parseFloat(f('sp-rate')?.value), mk = parseFloat(f('sp-markup')?.value) || 0, cur = f('sp-cur')?.value || '';
      if (!(rate > 0)) { preview.textContent = 'Enter the exchange rate to see a price example.'; return; }
      const sample = cur === 'IDR' ? 10000 : 10;
      const cost = sample / rate;
      preview.textContent = `Example: supplier price ${sample.toLocaleString()} ${cur} → your cost ${money(cost, d.shopCurrency)} → you sell at ${money(cost * (1 + mk / 100), d.shopCurrency)}`;
    };
    const save = el('button', { class: 'btn btn-primary', text: isNew ? 'Add & sync' : 'Save' });
    save.onclick = async () => {
      const payload = {
        name: f('sp-name').value.trim(), type: f('sp-type').value, baseUrl: f('sp-url').value.trim(),
        currency: f('sp-cur').value.trim(), rate: parseFloat(f('sp-rate').value), markupPct: parseFloat(f('sp-markup').value),
      };
      const key = f('sp-key').value.trim();
      if (key) payload.apiKey = key;
      if (isNew && !key) return toast('Enter the API key', 'bad');
      if (!(payload.rate > 0)) return toast('Enter the exchange rate', 'bad');
      save.disabled = true; save.textContent = isNew ? 'Connecting…' : 'Saving…';
      try {
        if (isNew) {
          const r = await API.post('/suppliers', payload);
          closeModal();
          if (r.syncError) toast(`Saved, but sync failed: ${r.syncError}`, 'bad');
          else toast(`Connected! ${r.sync.variants} products found — turn on “In my shop” for the ones you want to sell`);
          supplierProducts(r.supplier.id);
        } else {
          await API.put(`/suppliers/${s.id}`, payload);
          closeModal(); toast('Supplier saved — prices recalculated'); suppliers();
        }
      } catch (e) { toast(e.message, 'bad'); save.disabled = false; save.textContent = isNew ? 'Add & sync' : 'Save'; }
    };
    modal({ title: isNew ? 'Add supplier' : `Edit ${s.name}`, subtitle: 'The API key is stored encrypted and never shown again.', body: el('div', {}, [body, preview]), footer: [el('button', { class: 'btn btn-ghost', text: 'Cancel', onclick: closeModal }), save], wide: true });
    ['sp-rate', 'sp-markup', 'sp-cur'].forEach((id) => f(id).addEventListener('input', updatePreview));
    f('sp-type').addEventListener('change', () => { const t = types.find((x) => x.type === f('sp-type').value); if (t && isNew) { f('sp-url').value = t.defaultBaseUrl; f('sp-cur').value = t.defaultCurrency; f('sp-rate').value = t.defaultCurrency === d.shopCurrency ? 1 : ''; updatePreview(); } });
    updatePreview();
  }

  async function supplierTest(s) {
    modal({ title: `Testing ${s.name}…`, body: el('div', {}, [spinner()]), wide: true });
    const r = await API.post(`/suppliers/${s.id}/test`);
    if (!r.ok) {
      return modal({ title: '❌ Connection failed', body: el('div', {}, [
        el('div', { class: 'kv' }, [
          el('div', { class: 'k', text: 'Error' }), el('div', { class: 'v', text: r.error }),
          el('div', { class: 'k', text: 'Code' }), el('div', { class: 'v mono', text: r.code || '—' }),
          el('div', { class: 'k', text: 'HTTP' }), el('div', { class: 'v', text: String(r.status || '—') }),
          el('div', { class: 'k', text: 'Request ID' }), el('div', { class: 'v mono', text: r.requestId || '—' }),
        ]),
      ]), footer: [el('button', { class: 'btn', text: 'Close', onclick: closeModal })], wide: true });
    }
    const t = el('table');
    t.appendChild(el('thead', {}, [el('tr', {}, ['Variant', 'Name', 'Supplier price', 'Stock', 'Your cost', 'Your price'].map((h) => el('th', { text: h })))]));
    t.appendChild(el('tbody', {}, r.sampleParsed.map((v) => el('tr', {}, [
      el('td', { class: 'mono', text: v.variantId }), el('td', { text: v.name }), el('td', { text: fmtNum(v.supplierPrice, s.currency) }),
      el('td', { text: String(v.stock) }), el('td', { text: money(v.cost) }), el('td', { class: 't-strong', text: money(v.price) }),
    ]))));
    modal({
      title: '✅ Connected',
      subtitle: `${r.variantCount} products found. Check the parsed values match the supplier's raw data.`,
      body: el('div', {}, [
        el('h3', { style: 'font-family:var(--font-head);margin:0 0 6px', text: 'Parsed (first 5)' }),
        el('div', { class: 'table-wrap' }, [t]),
        el('h3', { style: 'font-family:var(--font-head);margin:16px 0 6px', text: '/ping' }),
        el('pre', { class: 'mono', style: 'white-space:pre-wrap;font-size:12px;max-height:160px;overflow:auto', text: JSON.stringify(r.ping, null, 2) }),
        el('h3', { style: 'font-family:var(--font-head);margin:16px 0 6px', text: 'Raw /products sample' }),
        el('pre', { class: 'mono', style: 'white-space:pre-wrap;font-size:12px;max-height:260px;overflow:auto', text: JSON.stringify(r.sampleRaw, null, 2) }),
      ]),
      footer: [el('button', { class: 'btn', text: 'Copy raw sample', onclick: () => copy(JSON.stringify(r.sampleRaw, null, 2)) }), el('button', { class: 'btn btn-primary', text: 'Close', onclick: closeModal })],
      wide: true,
    });
  }

  const supState = { id: null, q: '', filter: 'all' };
  async function supplierProducts(id) {
    if (supState.id !== id) Object.assign(supState, { id, q: '', filter: 'all' });
    loading();
    let d;
    try { d = await API.get(`/suppliers/${id}/products`); } catch (e) { return mount(errorBox(e)); }
    const s = d.supplier;
    const reload = () => supplierProducts(id);
    const bulk = (label, cls, payload, msg, confirmOpts) => el('button', { class: `btn btn-sm ${cls}`, text: label, onclick: async () => {
      if (confirmOpts && !(await confirmDialog(confirmOpts))) return;
      try { const r = await API.post(`/suppliers/${id}/products/select`, payload); toast(`${r.count} ${msg}`); reload(); } catch (e) { toast(e.message, 'bad'); }
    } });

    const search = el('input', { placeholder: 'Search products…', value: supState.q });
    const tableWrap = el('div', { class: 'table-wrap' });
    const draw = () => {
      const q = supState.q.toLowerCase();
      const rows = d.products.filter((p) => (!q || p.name.toLowerCase().includes(q)) &&
        (supState.filter === 'all' || (supState.filter === 'selected' ? p.selected : !p.selected)));
      tableWrap.innerHTML = '';
      if (!rows.length) return tableWrap.appendChild(emptyState('📦', d.products.length ? 'No products match' : 'No products imported yet — press Sync now'));
      const t = el('table');
      t.appendChild(el('thead', {}, [el('tr', {}, ['Product', `Supplier price (${s.currency})`, 'Your cost', 'Markup %', 'Your price', 'Stock', 'Sold', 'In my shop'].map((h) => el('th', { text: h })))]));
      t.appendChild(el('tbody', {}, rows.map((p) => {
        const sw = el('input', { type: 'checkbox' }); sw.checked = p.selected;
        sw.onchange = async () => {
          try {
            await API.post(`/suppliers/${id}/products/select`, { selected: sw.checked, productIds: [p.id] });
            p.selected = sw.checked; p.isActive = sw.checked;
            toast(sw.checked ? `Added to your shop: ${p.name}` : `Removed from your shop: ${p.name}`);
            draw();
          } catch (e) { sw.checked = !sw.checked; toast(e.message, 'bad'); }
        };
        // Selected but hidden on the Products page → say so, it isn't on sale.
        const note = p.selected && !p.isActive ? el('div', { class: 't-muted', style: 'font-size:11px', text: 'hidden on Products page' }) : null;
        // Blank = follow the supplier default; a number = this product's own markup.
        const mk = el('input', { type: 'number', step: '0.1', min: '0', style: 'width:72px', placeholder: String(s.markupPct), value: p.markupPct == null ? '' : String(p.markupPct) });
        mk.onchange = async () => {
          try {
            const v = mk.value.trim() === '' ? null : Number(mk.value);
            await API.post(`/suppliers/${id}/products/markup`, { productIds: [p.id], markupPct: v });
            toast(v == null ? `${p.name}: default markup (${s.markupPct}%)` : `${p.name}: markup ${v}%`);
            reload();
          } catch (e) { toast(e.message, 'bad'); }
        };
        return el('tr', {}, [
          el('td', {}, [el('div', { class: 't-strong', text: p.name }), el('div', { class: 't-muted mono', style: 'font-size:11px', text: p.variantId }), note]),
          el('td', { text: fmtNum(p.supplierPrice) }),
          el('td', { class: 't-muted', text: money(p.cost) }),
          el('td', {}, [mk]),
          el('td', { class: 't-strong', text: money(p.price) }),
          el('td', {}, [el('span', { class: `stock-chip ${p.supplierStock === 0 ? 'zero' : p.supplierStock <= 3 ? 'low' : ''}`, text: p.supplierStock === 0 ? 'Out' : String(p.supplierStock) })]),
          el('td', { text: String(p.sold) }),
          el('td', {}, [el('label', { class: 'switch' }, [sw, el('span', { class: 'track' })])]),
        ]);
      })));
      tableWrap.appendChild(t);
    };
    search.addEventListener('input', () => { supState.q = search.value; draw(); });
    const selectedCount = d.products.filter((p) => p.selected).length;
    const seg = el('div', { class: 'seg' }, [['all', `All (${d.products.length})`], ['selected', `Selected (${selectedCount})`], ['unselected', 'Not selected']].map(([v, l]) =>
      el('button', { class: supState.filter === v ? 'active' : '', text: l, onclick: () => { supState.filter = v; reload(); } })));

    mount(el('div', {}, [
      el('div', { class: 'toolbar' }, [
        el('button', { class: 'btn btn-sm', text: '‹ All suppliers', onclick: () => suppliers() }),
        el('h2', { style: 'font-family:var(--font-head);margin:0 0 0 8px', text: `🚚 ${s.name}` }),
        el('span', { class: 't-muted', text: `Balance: ${fmtNum(s.balance, s.currency)} · +${s.markupPct}% default markup · synced ${s.lastSyncAt ? timeAgo(s.lastSyncAt) : 'never'}` }),
      ]),
      el('div', { class: 'card', style: 'margin-top:14px' }, [
        el('div', { class: 'row-flex', style: 'gap:8px;flex-wrap:wrap;margin-bottom:12px' }, [
          el('div', { class: 'search grow' }, [search]), seg,
          bulk('✅ Add all in stock', 'btn-primary', { selected: true, inStockOnly: true }, 'products added to your shop'),
          bulk('Remove all', 'btn-danger', { selected: false }, 'products removed from your shop',
            { title: 'Remove all from your shop?', message: `All ${selectedCount} selected products from ${s.name} will be removed from your Products page and the bot.`, confirmText: 'Remove all', danger: true }),
          el('button', { class: 'btn btn-sm', text: '% Set markup (shown)', title: 'Apply one markup % to every product currently shown (use search/filter first)', onclick: async () => {
            const q = supState.q.toLowerCase();
            const shown = d.products.filter((p) => (!q || p.name.toLowerCase().includes(q)) &&
              (supState.filter === 'all' || (supState.filter === 'selected' ? p.selected : !p.selected)));
            if (!shown.length) return toast('No products shown', 'bad');
            const input = window.prompt(`Markup % for ${shown.length} shown products (e.g. 20 or 30). Leave empty to reset to supplier default (${s.markupPct}%):`, '');
            if (input === null) return;
            try {
              const r = await API.post(`/suppliers/${id}/products/markup`, { productIds: shown.map((p) => p.id), markupPct: input.trim() === '' ? null : Number(input) });
              toast(`Markup updated on ${r.count} products`); reload();
            } catch (e) { toast(e.message, 'bad'); }
          } }),
          el('button', { class: 'btn btn-sm', text: '🔄 Sync now', onclick: async () => { try { const r = await API.post(`/suppliers/${id}/sync`); toast(`Synced ${r.result.variants} products`); reload(); } catch (e) { toast(e.message, 'bad'); } } }),
        ]),
        el('div', { class: 'hint', style: 'margin-bottom:10px', text: 'Turn on “In my shop” for the products you want to sell — only those appear on your Products page and in the bot. Rename them or change emoji/category on the Products page; price and stock always follow the supplier.' }),
        tableWrap,
      ]),
    ]));
    draw();
  }

  // ============================ RESELLER API ============================
  async function apiKeys() {
    loading();
    let data;
    try { data = await API.get('/api-keys'); } catch (e) { return mount(errorBox(e)); }
    const base = data.baseUrl;

    const nameInput = el('input', { placeholder: 'Reseller / store name, e.g. Rahim Store' });
    const tgInput = el('input', { placeholder: 'Reseller Telegram ID (optional — enables ordering)', inputmode: 'numeric' });
    const createBtn = el('button', { class: 'btn btn-primary', html: '＋ Create API key' });
    createBtn.onclick = async () => {
      const name = nameInput.value.trim();
      if (!name) return toast('Enter a name for this key', 'bad');
      createBtn.disabled = true;
      try {
        const r = await API.post('/api-keys', { name, telegramId: tgInput.value.trim() });
        showNewKey(r.apiKey, r.key.name);
      } catch (e) { toast(e.message, 'bad'); createBtn.disabled = false; }
    };

    const createCard = el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: '🔑 New reseller key' }), el('div', { class: 'sub', text: 'One key per reseller, so you can revoke them individually' })]),
      el('div', { style: 'display:flex;flex-direction:column;gap:10px' }, [nameInput, tgInput, el('div', {}, [createBtn])]),
      el('div', { class: 'hint', style: 'margin-top:10px', text: 'With a Telegram ID linked, the reseller can order through the API, paid from that account’s wallet balance. They top up in the bot, or you add balance from the reseller’s Details page. Without one, the key can only read products and stock.' }),
    ]);

    const keysBody = data.keys.length
      ? (() => {
          const t = el('table');
          t.appendChild(el('thead', {}, [el('tr', {}, ['Name', 'Key', 'Reseller account', 'API sales', 'Status', 'Last used', ''].map((h) => el('th', { text: h })))]));
          const tb = el('tbody');
          for (const k of data.keys) {
            const toggle = el('button', { class: 'btn btn-sm', text: k.isActive ? 'Disable' : 'Enable', onclick: async () => {
              try { await API.put(`/api-keys/${k.id}`, { isActive: !k.isActive }); toast(k.isActive ? 'Key disabled' : 'Key enabled'); apiKeys(); } catch (e) { toast(e.message, 'bad'); }
            } });
            const del = el('button', { class: 'btn btn-sm btn-danger', text: 'Delete', onclick: async () => {
              if (!(await confirmDialog({ title: 'Delete API key?', message: `“${k.name}” will stop receiving your products and stock immediately.`, confirmText: 'Delete', danger: true }))) return;
              try { await API.del(`/api-keys/${k.id}`); toast('Key deleted'); apiKeys(); } catch (e) { toast(e.message, 'bad'); }
            } });
            const link = el('button', { class: 'btn btn-sm', text: k.user ? 'Unlink' : 'Link account', onclick: () => linkKeyModal(k) });
            const account = k.user
              ? el('div', {}, [
                  el('div', { text: k.user.username ? '@' + k.user.username : (k.user.firstName || 'User') }),
                  el('div', { class: 't-muted mono', text: `${k.user.telegramId} · ${money(k.user.balance)}` }),
                ])
              : el('span', { class: 't-muted', text: 'not linked (read-only)' });
            const open = () => resellerDetail(k.id);
            tb.appendChild(el('tr', {}, [
              el('td', {}, [el('a', { class: 't-strong', style: 'cursor:pointer;text-decoration:underline', text: k.name, onclick: open })]),
              el('td', { class: 'mono', text: k.keyPrefix + '…' }),
              el('td', {}, [account]),
              el('td', {}, [el('div', { class: 't-strong', text: money(k.stats.revenue) }), el('div', { class: 't-muted', style: 'font-size:11px', text: `${k.stats.orders} orders` })]),
              el('td', {}, [el('span', { class: `badge ${k.isActive ? 'DELIVERED' : 'CANCELLED'}`, text: k.isActive ? 'active' : 'disabled' })]),
              el('td', { text: k.lastUsedAt ? timeAgo(k.lastUsedAt) : 'never' }),
              el('td', {}, [el('div', { class: 'row-flex', style: 'gap:6px' }, [el('button', { class: 'btn btn-sm btn-primary', text: 'Details', onclick: open }), link, toggle, del])]),
            ]));
          }
          t.appendChild(tb);
          return el('div', { class: 'table-wrap' }, [t]);
        })()
      : emptyState('🔑', 'No API keys yet. Create one for each reseller.');

    const keysCard = el('div', { class: 'card', style: 'margin-top:18px' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: 'Reseller keys' })]),
      keysBody,
    ]);

    const example = `curl -H "X-API-Key: YOUR_KEY" ${base}/products`;
    const docsCard = el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: '📘 How resellers connect' })]),
      el('div', { class: 'field' }, [el('span', { text: 'API base URL' }),
        el('div', { class: 'row-flex' }, [el('input', { value: base, readonly: true, class: 'mono' }), el('button', { class: 'btn btn-sm', text: 'Copy', onclick: () => copy(base) })])]),
      el('div', { class: 'kv', style: 'margin-top:12px' }, [
        el('div', { class: 'k mono', text: 'GET /products' }), el('div', { class: 'v', text: 'All active products with live stock' }),
        el('div', { class: 'k mono', text: 'GET /products/:id' }), el('div', { class: 'v', text: 'A single product' }),
        el('div', { class: 'k mono', text: 'GET /stock' }), el('div', { class: 'v', text: 'Just { productId: stock } — cheap to poll' }),
        el('div', { class: 'k mono', text: 'GET /balance' }), el('div', { class: 'v', text: 'Reseller wallet balance (linked keys)' }),
        el('div', { class: 'k mono', text: 'POST /orders' }), el('div', { class: 'v', text: '{ productId, quantity, reference } → pays from balance, returns the codes instantly' }),
        el('div', { class: 'k mono', text: 'GET /orders[/:id]' }), el('div', { class: 'v', text: 'Order history / one order (by ORD id or reference)' }),
      ]),
      el('div', { class: 'hint', style: 'margin-top:12px', text: 'Send the key in the X-API-Key header. Limit: 120 requests/minute per key. stock is null for unlimited products. Reusing the same reference returns the original order instead of buying twice.' }),
      el('div', { class: 'field', style: 'margin-top:12px' }, [el('span', { text: 'Example' }),
        el('div', { class: 'row-flex' }, [el('input', { value: example, readonly: true, class: 'mono' }), el('button', { class: 'btn btn-sm', text: 'Copy', onclick: () => copy(example) })])]),
    ]);

    const sm = data.summary || { resellers: 0, activeResellers: 0, orders: 0, spent: 0, profit: 0 };
    const summaryTiles = el('div', { class: 'grid cols-4', style: 'margin-bottom:18px' }, [
      statTile({ icon: '👥', label: 'Total resellers', value: String(sm.resellers), delta: `${sm.activeResellers} active` }),
      statTile({ icon: '🧾', label: 'Total API orders', value: String(sm.orders) }),
      statTile({ icon: '💸', label: 'Total spent by resellers', value: money(sm.spent) }),
      statTile({ icon: '📈', label: 'Total profit from resellers', value: money(sm.profit) }),
    ]);

    mount(el('div', {}, [summaryTiles, el('div', { class: 'grid cols-2' }, [createCard, docsCard]), keysCard]));
  }

  // One reseller: account, wallet, API sales stats, top products, order history.
  const resellerState = { id: null, source: 'api', page: 1 };
  async function resellerDetail(id, opts = {}) {
    if (resellerState.id !== id) Object.assign(resellerState, { id, source: 'api', page: 1 });
    Object.assign(resellerState, opts);
    loading();
    let d;
    try { d = await API.get(`/api-keys/${id}/details?source=${resellerState.source}&page=${resellerState.page}`); }
    catch (e) { return mount(errorBox(e)); }
    const k = d.key; const a = d.account; const s = d.stats;
    const reload = () => resellerDetail(id);

    const head = el('div', { class: 'toolbar' }, [
      el('button', { class: 'btn btn-sm', text: '‹ All resellers', onclick: () => apiKeys() }),
      el('h2', { style: 'font-family:var(--font-head);margin:0 0 0 8px', text: k.name }),
      el('span', { class: `badge ${k.isActive ? 'DELIVERED' : 'CANCELLED'}`, text: k.isActive ? 'key active' : 'key disabled' }),
      a?.isBanned ? el('span', { class: 'badge FAILED', text: 'account banned' }) : null,
    ]);

    const tiles = el('div', { class: 'grid cols-4', style: 'margin-top:14px' }, [
      statTile({ icon: '💳', label: 'Wallet Balance', value: a ? money(a.balance) : '—', delta: a ? 'available to order' : 'no account linked', tint: 'linear-gradient(135deg,#37d399,#22d3ee)' }),
      statTile({ icon: '💰', label: 'API Sales', value: money(s.revenue), delta: `+${money(s.todayRevenue)} today`, tint: 'linear-gradient(135deg,#6c5cff,#a855f7)' }),
      statTile({ icon: '🧾', label: 'API Orders', value: num(s.orders), delta: `${num(s.units)} units · ${num(s.last30Orders)} in 30 days`, tint: 'linear-gradient(135deg,#22d3ee,#6c5cff)' }),
      statTile({ icon: s.profit >= 0 ? '📈' : '📉', label: 'Profit from Reseller', value: money(s.profit), delta: `${money(s.last30Revenue)} sales in 30 days`, tint: 'linear-gradient(135deg,#37d399,#6c5cff)' }),
    ]);

    // ---- Account card (wallet + actions) ----
    let accountCard;
    if (a) {
      const balInput = el('input', { type: 'number', step: '0.01', placeholder: 'e.g. 50 or -10', style: 'max-width:140px' });
      const msgArea = el('textarea', { placeholder: 'Message this reseller on Telegram…', style: 'min-height:60px' });
      accountCard = el('div', { class: 'card' }, [
        el('div', { class: 'card-head' }, [el('h3', { text: '👤 Reseller account' })]),
        el('div', { class: 'kv' }, [
          el('div', { class: 'k', text: 'Name' }), el('div', { class: 'v', text: [a.firstName, a.lastName].filter(Boolean).join(' ') || '—' }),
          el('div', { class: 'k', text: 'Username' }), el('div', { class: 'v', text: a.username ? '@' + a.username : '—' }),
          el('div', { class: 'k', text: 'Telegram ID' }), el('div', { class: 'v mono', text: a.telegramId }),
          el('div', { class: 'k', text: 'Balance' }), el('div', { class: 'v t-strong', text: money(a.balance) }),
          el('div', { class: 'k', text: 'Total topped up' }), el('div', { class: 'v', text: s.topups ? `${money(s.topups.total)} (${s.topups.count}×)` : '—' }),
          el('div', { class: 'k', text: 'Total spent (bot + API)' }), el('div', { class: 'v', text: money(a.totalSpent) }),
          el('div', { class: 'k', text: 'Last seen in bot' }), el('div', { class: 'v', text: timeAgo(a.lastSeenAt) }),
          el('div', { class: 'k', text: 'Key last used' }), el('div', { class: 'v', text: k.lastUsedAt ? timeAgo(k.lastUsedAt) : 'never' }),
          el('div', { class: 'k', text: 'Key created' }), el('div', { class: 'v', text: dateTime(k.createdAt) }),
        ]),
        el('div', { class: 'row-flex', style: 'gap:8px;flex-wrap:wrap;margin-top:12px' }, [
          balInput,
          el('button', { class: 'btn btn-sm btn-primary', html: '💰 Adjust balance', onclick: async () => {
            const delta = parseFloat(balInput.value);
            if (!isFinite(delta) || delta === 0) return toast('Enter an amount (negative to deduct)', 'bad');
            try { const r = await API.post(`/users/${a.id}/balance`, { delta }); toast(`New balance: ${money(r.balance)}`); reload(); } catch (e) { toast(e.message, 'bad'); }
          } }),
          el('button', { class: 'btn btn-sm', text: k.isActive ? 'Disable key' : 'Enable key', onclick: async () => {
            try { await API.put(`/api-keys/${k.id}`, { isActive: !k.isActive }); toast(k.isActive ? 'Key disabled' : 'Key enabled'); reload(); } catch (e) { toast(e.message, 'bad'); }
          } }),
          el('button', { class: `btn btn-sm ${a.isBanned ? 'btn-good' : 'btn-danger'}`, html: a.isBanned ? '✓ Unban account' : '⛔ Ban account', onclick: async () => {
            try { await API.post(`/users/${a.id}/ban`, { banned: !a.isBanned }); toast(a.isBanned ? 'Account unbanned' : 'Account banned — API ordering blocked'); reload(); } catch (e) { toast(e.message, 'bad'); }
          } }),
        ]),
        el('div', { style: 'margin-top:12px' }, [msgArea, el('div', { style: 'margin-top:8px' }, [el('button', { class: 'btn btn-sm', html: '📨 Send message', onclick: async () => {
          const text = msgArea.value.trim(); if (!text) return toast('Type a message', 'bad');
          try { const r = await API.post(`/users/${a.id}/message`, { text }); toast(r.ok ? 'Message sent' : (r.error || 'Failed'), r.ok ? 'good' : 'bad'); if (r.ok) msgArea.value = ''; } catch (e) { toast(e.message, 'bad'); }
        } })])]),
      ]);
    } else {
      accountCard = el('div', { class: 'card' }, [
        el('div', { class: 'card-head' }, [el('h3', { text: '👤 Reseller account' })]),
        emptyState('🔗', 'No Telegram account linked — this key can only read products and stock.'),
        el('div', { style: 'text-align:center' }, [el('button', { class: 'btn btn-primary btn-sm', text: 'Link account', onclick: () => linkKeyModal(k, reload) })]),
      ]);
    }

    // ---- Top products ----
    const topCard = el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: '🏆 Top products via API' }), s.notDelivered ? el('div', { class: 'sub', text: `${s.notDelivered} API order(s) not delivered` }) : null]),
      d.topProducts.length
        ? el('div', { class: 'table-wrap' }, [(() => {
            const t = el('table');
            t.appendChild(el('thead', {}, [el('tr', {}, ['Product', 'Units', 'Sales'].map((h) => el('th', { text: h })))]));
            t.appendChild(el('tbody', {}, d.topProducts.map((p) => el('tr', {}, [el('td', { text: p.name }), el('td', { text: num(p.units) }), el('td', { class: 't-strong', text: money(p.revenue) })]))));
            return t;
          })()])
        : emptyState('📦', 'No API sales yet'),
    ]);

    // ---- Orders ----
    const tabs = [['api', 'API orders'], ['all', 'All activity'], ['topup', 'Top-ups']];
    const seg = el('div', { class: 'seg' }, tabs.map(([v, label]) => el('button', {
      class: resellerState.source === v ? 'active' : '', text: label,
      disabled: v !== 'api' && !a ? true : null,
      onclick: () => resellerDetail(id, { source: v, page: 1 }),
    })));
    const ordersBody = d.orders.length
      ? el('div', { class: 'table-wrap' }, [(() => {
          const t = el('table');
          t.appendChild(el('thead', {}, [el('tr', {}, ['Order', 'Source', 'Reference', 'Items', 'Amount', 'Status', 'When'].map((h) => el('th', { text: h })))]));
          const tb = el('tbody');
          for (const o of d.orders) {
            tb.appendChild(el('tr', { style: 'cursor:pointer', onclick: () => orderDetail(o.id) }, [
              el('td', { class: 'mono t-strong', text: o.publicId }),
              el('td', {}, [el('span', { class: `badge ${o.source === 'API' ? 'PAID' : o.source === 'Top-up' ? 'DELIVERED' : 'PENDING'}`, text: o.source })]),
              el('td', { class: 'mono t-muted', text: o.reference || '—' }),
              el('td', { class: 't-muted', text: truncate(o.summary, 40) }),
              el('td', { class: 't-strong', text: money(o.amount, o.currency) }),
              el('td', {}, [badge(o.status)]),
              el('td', { class: 't-muted', text: dateTime(o.createdAt) }),
            ]));
          }
          t.appendChild(tb);
          return t;
        })()])
      : emptyState('🧾', 'No orders here yet');
    const ordersCard = el('div', { class: 'card', style: 'margin-top:18px' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: '🧾 Orders' }), seg]),
      ordersBody,
      pager(d, (p) => resellerDetail(id, { page: p })),
    ]);

    mount(el('div', {}, [head, tiles, el('div', { class: 'grid cols-2', style: 'margin-top:18px' }, [accountCard, topCard]), ordersCard]));
  }

  function linkKeyModal(k, after) {
    const save = async (telegramId) => {
      try { await API.put(`/api-keys/${k.id}`, { telegramId }); closeModal(); toast(telegramId ? 'Account linked — ordering enabled' : 'Account unlinked — key is read-only'); (after || apiKeys)(); }
      catch (e) { toast(e.message, 'bad'); }
    };
    if (k.user) {
      return confirmDialog({ title: 'Unlink reseller account?', message: `“${k.name}” will no longer be able to place orders. Products and stock stay readable.`, confirmText: 'Unlink', danger: true })
        .then((ok) => ok && save(''));
    }
    const input = el('input', { placeholder: 'Telegram numeric ID, e.g. 123456789', inputmode: 'numeric' });
    modal({
      title: 'Link reseller account',
      subtitle: `Orders from “${k.name}” will be paid from this account’s wallet balance.`,
      body: el('div', {}, [input, el('div', { class: 'hint', style: 'margin-top:8px', text: 'The reseller must have started the bot at least once.' })]),
      footer: [el('button', { class: 'btn btn-primary', text: 'Link', onclick: () => { const v = input.value.trim(); if (!v) return toast('Enter a Telegram ID', 'bad'); save(v); } })],
    });
  }

  function showNewKey(rawKey, name) {
    modal({
      title: 'API key created',
      subtitle: `For ${name}. Copy it now — it will not be shown again.`,
      body: el('div', {}, [
        el('div', { class: 'row-flex' }, [el('input', { value: rawKey, readonly: true, class: 'mono' }), el('button', { class: 'btn btn-sm', text: 'Copy', onclick: () => copy(rawKey) })]),
      ]),
      footer: [el('button', { class: 'btn btn-primary', text: 'Done', onclick: () => { closeModal(); apiKeys(); } })],
    });
  }

  function healthPill(ok) { return el('span', { class: `badge ${ok ? 'DELIVERED' : 'FAILED'}`, text: ok ? 'connected' : 'not configured' }); }

  // ============================ shared bits ============================
  // ============================ RESELLER BOTS ============================
  // Resellers' own Telegram bots, hosted here. They sell this shop's products
  // at the reseller's price; the reseller earns the margin and withdraws it.
  async function resellerBots() {
    loading();
    let d;
    try { d = await API.get('/reseller-bots'); } catch (e) { return mount(errorBox(e)); }
    const wrap = el('div');

    const totals = d.bots.reduce((t, b) => ({ sales: t.sales + b.sales, profit: t.profit + b.profit, owed: t.owed + b.balance, live: t.live + (b.running ? 1 : 0) }), { sales: 0, profit: 0, owed: 0, live: 0 });
    wrap.appendChild(el('div', { class: 'grid cols-4' }, [
      statTile({ icon: '🤖', label: 'Reseller Bots', value: num(d.bots.length), delta: `${totals.live} running`, tint: 'linear-gradient(135deg,#6c5cff,#a855f7)' }),
      statTile({ icon: '🛒', label: 'Sales via Resellers', value: money(totals.sales), delta: 'delivered orders', tint: 'linear-gradient(135deg,#22d3ee,#6c5cff)' }),
      statTile({ icon: '💸', label: 'Reseller Profit', value: money(totals.profit), delta: 'earned by resellers', tint: 'linear-gradient(135deg,#37d399,#22d3ee)' }),
      statTile({ icon: '🏦', label: 'Owed to Resellers', value: money(totals.owed), delta: `${d.pendingWithdrawals.length} withdrawal(s) waiting`, tint: 'linear-gradient(135deg,#ffb020,#ff5c7a)' }),
    ]));

    // New store applications from the customer bot ("Launch Your Own Store").
    if (d.applications?.length) {
      const tb = el('tbody');
      for (const a of d.applications) {
        tb.appendChild(el('tr', {}, [
          el('td', {}, [el('div', { class: 't-strong', text: a.name || '—' }), el('div', { class: 't-muted mono', style: 'font-size:11px', text: a.telegramId })]),
          el('td', {}, [el('a', { href: `https://t.me/${a.botUsername}`, target: '_blank', text: '@' + a.botUsername })]),
          el('td', { class: 't-muted', text: timeAgo(a.createdAt) }),
          el('td', { class: 't-muted', style: 'font-size:12px;max-width:220px', text: a.note ? `Last try: ${truncate(a.note, 90)}` : '' }),
          el('td', {}, [
            el('button', { class: 'btn btn-sm btn-good', text: '✓ Approve', onclick: (ev) => doApplication(a, 'approve', ev.target) }), ' ',
            el('button', { class: 'btn btn-sm btn-danger', text: 'Reject', onclick: (ev) => doApplication(a, 'reject', ev.target) }),
          ]),
        ]));
      }
      wrap.appendChild(el('div', { class: 'card', style: 'margin-top:18px' }, [
        el('div', { class: 'card-head' }, [el('div', {}, [el('h3', { text: `🚀 Store applications (${d.applications.length})` }), el('div', { class: 'sub', text: 'Customers who tapped "Launch Your Own Store" in your bot. Approve to start their bot on your server.' })])]),
        el('div', { class: 'table-wrap' }, [el('table', {}, [el('thead', {}, [el('tr', {}, ['Applicant', 'Their bot', 'Applied', '', ''].map((t) => el('th', { text: t })))]), tb])]),
      ]));
    }

    // Pending withdrawals first: they are money someone is waiting for.
    if (d.pendingWithdrawals.length) {
      const tb = el('tbody');
      for (const w of d.pendingWithdrawals) {
        tb.appendChild(el('tr', {}, [
          el('td', {}, [el('div', { class: 't-strong', text: '@' + w.username }), el('div', { class: 't-muted', text: w.ownerName || '' })]),
          el('td', { class: 't-strong', text: money(w.amount) }),
          el('td', { text: w.method }),
          el('td', {}, [el('span', { class: 'mono', text: w.account }), ' ', el('button', { class: 'btn btn-sm', text: 'Copy', onclick: () => copy(w.account) })]),
          el('td', { class: 't-muted', text: timeAgo(w.createdAt) }),
          el('td', {}, [
            el('button', { class: 'btn btn-sm btn-good', text: '✓ Mark paid', onclick: () => doWithdrawal(w, 'paid') }), ' ',
            el('button', { class: 'btn btn-sm btn-danger', text: 'Reject', onclick: () => doWithdrawal(w, 'reject') }),
          ]),
        ]));
      }
      wrap.appendChild(el('div', { class: 'card', style: 'margin-top:18px' }, [
        el('div', { class: 'card-head' }, [el('div', {}, [el('h3', { text: '💸 Withdrawal requests' }), el('div', { class: 'sub', text: 'Send the money yourself, then mark it paid. Rejecting returns the amount to the reseller.' })])]),
        el('div', { class: 'table-wrap' }, [el('table', {}, [el('thead', {}, [el('tr', {}, ['Reseller', 'Amount', 'Method', 'Pay to', 'Requested', ''].map((t) => el('th', { text: t })))]), tb])]),
      ]));
    }

    const head = el('div', { class: 'card-head' }, [
      el('div', {}, [el('h3', { text: '🤖 Reseller bots' }), el('div', { class: 'sub', text: 'Each reseller sells your products through their own bot. Customers pay you; resellers earn their markup + your reseller discount.' })]),
      el('button', { class: 'btn btn-primary', text: '+ Add reseller bot', onclick: addResellerBotModal }),
    ]);
    const card = el('div', { class: 'card', style: 'margin-top:18px' }, [head]);
    if (!d.bots.length) {
      card.appendChild(emptyState('🤝', 'No reseller bots yet. Ask a reseller to create a bot with @BotFather and send you its token.'));
    } else {
      const tb = el('tbody');
      for (const b of d.bots) {
        const state = !b.isActive ? ['EXPIRED', 'off'] : b.running ? ['DELIVERED', 'running'] : ['FAILED', b.status === 'error' ? 'error' : 'stopped'];
        tb.appendChild(el('tr', { style: 'cursor:pointer', onclick: () => resellerBotDetail(b.id) }, [
          el('td', {}, [el('div', { class: 't-strong', text: '@' + b.username }), el('div', { class: 't-muted', text: b.shopName || '—' })]),
          el('td', {}, [el('div', { text: b.ownerName || '—' }), el('div', { class: 't-muted mono', style: 'font-size:11px', text: b.ownerTelegramId })]),
          el('td', {}, [el('span', { class: `badge ${state[0]}`, text: state[1] }), b.lastError && b.status === 'error' ? el('div', { class: 't-muted', style: 'font-size:11px;max-width:220px', text: truncate(b.lastError, 90) }) : null]),
          el('td', { text: `+${b.markupPct}%` }),
          el('td', { text: num(b.customers) }),
          el('td', { text: `${money(b.sales)} (${num(b.orders)})` }),
          el('td', { class: 't-strong', text: money(b.profit) }),
          el('td', { class: 't-strong', text: money(b.balance) }),
          el('td', {}, [
            el('span', { class: `badge ${b.subStatus === 'active' ? 'DELIVERED' : b.subStatus === 'grace' ? 'PENDING' : 'FAILED'}`, text: b.subStatus === 'active' ? fmtDay(b.paidUntil) : b.subStatus === 'grace' ? 'payment due' : 'closed (unpaid)' }),
            el('div', { class: 't-muted', style: 'font-size:11px', text: b.daysLeft >= 0 ? `${b.daysLeft} days left` : `${-b.daysLeft} days overdue` }),
          ]),
          el('td', {}, [el('span', { class: 'hint', text: '›' })]),
        ]));
      }
      card.appendChild(el('div', { class: 'table-wrap' }, [el('table', {}, [
        el('thead', {}, [el('tr', {}, ['Bot', 'Reseller', 'Status', 'Markup', 'Customers', 'Sales', 'Profit earned', 'Balance', 'Paid until', ''].map((t) => el('th', { text: t })))]),
        tb,
      ])]));
    }
    wrap.appendChild(card);

    // Monthly hosting fee settings.
    const bl = d.billing;
    const feeIn = el('input', { type: 'number', min: '0', step: '0.01', value: String(bl.fee) });
    const freeIn = el('input', { type: 'number', min: '0', step: '1', value: String(bl.freeDays) });
    const demoIn = el('input', { type: 'text', placeholder: 'e.g. Pixelsubdemo_bot', value: bl.demoBot || '' });
    const saveFee = el('button', { class: 'btn btn-primary', text: 'Save' });
    saveFee.onclick = async () => {
      saveFee.disabled = true;
      try { await API.post('/reseller-bots/settings', { fee: Number(feeIn.value), freeDays: Number(freeIn.value), demoBot: demoIn.value }); toast('Saved'); resellerBots(); }
      catch (e) { toast(e.message, 'bad'); saveFee.disabled = false; }
    };
    wrap.appendChild(el('div', { class: 'card', style: 'margin-top:18px' }, [
      el('div', { class: 'card-head' }, [el('div', {}, [
        el('h3', { text: '💳 Monthly hosting fee' }),
        el('div', { class: 'sub', text: `Collected so far: ${money(bl.collected)}. Taken every ${bl.periodDays} days from the reseller's profit balance, or their wallet. Unpaid for ${bl.graceDays} days → their bot closes for customers until they pay.` }),
      ])]),
      el('div', { class: 'form-grid' }, [
        el('label', { class: 'field' }, [el('span', { text: 'Fee per month (USDT)' }), feeIn]),
        el('label', { class: 'field' }, [el('span', { text: 'Free days for new bots' }), freeIn]),
        el('label', { class: 'field full' }, [el('span', { text: 'Demo bot (🧪 Test Bot button in "Launch Your Own Store")' }), demoIn]),
        el('div', { class: 'hint full', text: 'Changing these does not move dates already set. The new fee applies from each bot\'s next renewal; the free days apply to bots you add from now on.' }),
      ]),
      el('div', { style: 'margin-top:12px' }, [saveFee]),
    ]));
    wrap.appendChild(el('div', { class: 'hint', style: 'margin:14px 2px', text: 'Reseller cost = your price minus the product\'s "Reseller discount %" (set on the Products page). Resellers can only add a markup on top of your price, never sell below it.' }));
    mount(wrap);
  }

  async function doApplication(a, action, btn) {
    let note = '';
    if (action === 'reject') {
      const r = prompt(`Reject @${a.botUsername}? Optional reason (sent to the applicant):`, '');
      if (r === null) return;
      note = r;
    } else if (!(await confirmDialog({ title: `Approve @${a.botUsername}?`, message: `The bot starts on your server now and ${a.name || 'the applicant'} becomes its owner (free period first).`, confirmText: 'Approve & start' }))) return;
    if (btn) btn.disabled = true;
    try {
      const r = await API.post(`/reseller-bots/applications/${a.id}`, { action, note });
      toast(action === 'approve' ? (r.started ? `@${r.botUsername} is live — applicant notified` : `@${r.botUsername} added but not running`) : 'Rejected — applicant notified', action === 'approve' && !r.started ? 'bad' : 'good');
      resellerBots();
    } catch (e) { toast(e.message, 'bad'); if (btn) btn.disabled = false; }
  }

  async function doWithdrawal(w, action) {
    const ok = await confirmDialog({
      title: action === 'paid' ? 'Mark as paid?' : 'Reject withdrawal?',
      message: action === 'paid'
        ? `Confirm you have sent ${money(w.amount)} to ${w.method} ${w.account}. The reseller will be told it was paid.`
        : `${money(w.amount)} goes back to @${w.username}'s reseller balance.`,
      confirmText: action === 'paid' ? 'Yes, I paid it' : 'Reject',
      danger: action !== 'paid',
    });
    if (!ok) return;
    try { await API.post(`/reseller-bots/withdrawals/${w.id}`, { action }); toast(action === 'paid' ? 'Marked as paid — reseller notified' : 'Rejected — amount returned'); resellerBots(); }
    catch (e) { toast(e.message, 'bad'); }
  }

  function addResellerBotModal() {
    const body = el('div', { class: 'form-grid' }, [
      field('Bot token (from the reseller\'s @BotFather)', '<input id="rb-token" placeholder="123456789:AAH…" autocomplete="off" />', true),
      field('Reseller\'s Telegram ID', '<input id="rb-owner" placeholder="e.g. 5123456789" inputmode="numeric" />'),
      field('Reseller name (for you)', '<input id="rb-name" placeholder="e.g. Rahim" />'),
      el('div', { class: 'hint full', text: 'The reseller gets their Telegram ID from @userinfobot. Only that account can open the reseller panel with /panel in the bot. Ask the reseller to press Start in their bot once so it can message them.' }),
    ]);
    const save = el('button', { class: 'btn btn-primary', text: 'Add & start bot' });
    save.onclick = async () => {
      save.disabled = true; save.textContent = 'Checking token…';
      try {
        const r = await API.post('/reseller-bots', { token: $('#rb-token').value, ownerTelegramId: $('#rb-owner').value, ownerName: $('#rb-name').value });
        closeModal();
        toast(r.started ? `@${r.username} is live` : `@${r.username} added but not running: ${r.error || 'check the status'}`, r.started ? 'good' : 'bad');
        resellerBots();
      } catch (e) { toast(e.message, 'bad'); save.disabled = false; save.textContent = 'Add & start bot'; }
    };
    modal({ title: 'Add reseller bot', subtitle: 'The bot will run on your server and sell your products', body, footer: [el('button', { class: 'btn btn-ghost', text: 'Cancel', onclick: closeModal }), save] });
  }

  async function resellerBotDetail(id) {
    modal({ title: 'Reseller bot', body: el('div', {}, [spinner()]), wide: true });
    let d;
    try { d = await API.get(`/reseller-bots/${id}`); } catch (e) { return toast(e.message, 'bad'); }
    const b = d.bot;
    const body = el('div');
    body.appendChild(el('div', { class: 'kv' }, [
      el('div', { class: 'k', text: 'Bot' }), el('div', { class: 'v' }, [el('a', { href: `https://t.me/${b.username}`, target: '_blank', text: '@' + b.username })]),
      el('div', { class: 'k', text: 'Shop name' }), el('div', { class: 'v', text: b.shopName || '(your shop name)' }),
      el('div', { class: 'k', text: 'Reseller' }), el('div', { class: 'v', text: `${b.ownerName || '—'} · ${b.ownerTelegramId}` }),
      el('div', { class: 'k', text: 'Status' }), el('div', { class: 'v', text: !b.isActive ? 'switched off' : b.running ? 'running' : (b.lastError || b.status) }),
      el('div', { class: 'k', text: 'Markup' }), el('div', { class: 'v', text: `+${b.markupPct}% on your price` }),
      el('div', { class: 'k', text: 'Total earned' }), el('div', { class: 'v', text: money(b.totalEarned) }),
      el('div', { class: 'k', text: 'Balance (owed)' }), el('div', { class: 't-strong v', text: money(b.balance) }),
      el('div', { class: 'k', text: 'Subscription' }), el('div', { class: 'v', text: subText(d.subscription) }),
    ]));

    const actions = el('div', { style: 'margin-top:14px;display:flex;gap:10px;flex-wrap:wrap' }, [
      el('button', {
        class: `btn btn-sm ${b.isActive ? 'btn-danger' : 'btn-good'}`, text: b.isActive ? '⏸ Switch off' : '▶ Switch on',
        onclick: async () => {
          if (b.isActive && !confirm(`Switch off @${b.username}? It stops answering customers until you switch it on again.`)) return;
          try { const r = await API.post(`/reseller-bots/${id}/active`, { active: !b.isActive }); toast(!b.isActive ? (r.started ? 'Bot started' : 'Could not start — see status') : 'Bot switched off', !b.isActive && !r.started ? 'bad' : 'good'); closeModal(); resellerBots(); }
          catch (e) { toast(e.message, 'bad'); }
        },
      }),
      b.isActive ? el('button', { class: 'btn btn-sm', text: '↻ Restart', onclick: async () => {
        try { const r = await API.post(`/reseller-bots/${id}/restart`); toast(r.started ? 'Restarted' : (r.error || 'Could not start'), r.started ? 'good' : 'bad'); closeModal(); resellerBots(); }
        catch (e) { toast(e.message, 'bad'); }
      } }) : null,
      el('button', { class: 'btn btn-sm', text: '🎁 Give free days', onclick: async () => {
        const days = prompt(`How many free days for @${b.username}? They are added after ${fmtDay(d.subscription.paidUntil)} (or from today if that has passed).`, '30');
        if (!days) return;
        try { const r = await API.post(`/reseller-bots/${id}/grant-days`, { days: Number(days) }); toast(`Paid until ${fmtDay(r.paidUntil)}`); closeModal(); resellerBots(); }
        catch (e) { toast(e.message, 'bad'); }
      } }),
      el('button', { class: 'btn btn-sm', text: '🔑 New token', onclick: async () => {
        const token = prompt(`Paste the new token for @${b.username} (after the reseller revoked it in @BotFather):`);
        if (!token) return;
        try { const r = await API.post(`/reseller-bots/${id}/token`, { token }); toast(r.started ? 'Token updated — bot running' : 'Token saved, but the bot did not start', r.started ? 'good' : 'bad'); closeModal(); resellerBots(); }
        catch (e) { toast(e.message, 'bad'); }
      } }),
      el('button', { class: 'btn btn-sm btn-danger', text: '🗑 Delete', onclick: async () => {
        if (!(await confirmDialog({ title: `Delete @${b.username}?`, message: 'The bot stops and is removed from your server. Its past orders stay in your Orders list. This cannot be undone.', confirmText: 'Delete', danger: true }))) return;
        try { await API.del(`/reseller-bots/${id}`); toast('Deleted'); resellerBots(); }
        catch (e) { toast(e.message, 'bad'); }
      } }),
    ]);
    body.appendChild(actions);

    const ot = el('tbody');
    for (const o of d.orders) {
      ot.appendChild(el('tr', {}, [
        el('td', { class: 'mono', text: o.publicId }), el('td', { text: o.customer }), el('td', { text: o.kind === 'TOPUP' ? 'Wallet top-up' : truncate(o.items, 40) }),
        el('td', {}, [badge(o.status)]), el('td', { text: money(o.amount) }), el('td', { class: 't-strong', text: o.kind === 'TOPUP' ? '—' : money(o.profit) }),
        el('td', { class: 't-muted', text: timeAgo(o.createdAt) }),
      ]));
    }
    body.appendChild(el('h3', { text: 'Recent orders', style: 'margin:18px 0 8px' }));
    body.appendChild(d.orders.length
      ? el('div', { class: 'table-wrap' }, [el('table', {}, [el('thead', {}, [el('tr', {}, ['Order', 'Customer', 'Items', 'Status', 'Amount', 'Reseller profit', ''].map((t) => el('th', { text: t })))]), ot])])
      : el('div', { class: 'hint', text: 'No orders yet.' }));

    if (d.withdrawals.length) {
      const wt = el('tbody');
      for (const w of d.withdrawals) {
        wt.appendChild(el('tr', {}, [el('td', { text: money(w.amount) }), el('td', { text: `${w.method} · ${w.account}` }), el('td', {}, [badge(w.status === 'PAID' ? 'DELIVERED' : w.status === 'REJECTED' ? 'FAILED' : 'PENDING')]), el('td', { class: 't-muted', text: dateTime(w.createdAt) })]));
      }
      body.appendChild(el('h3', { text: 'Withdrawals', style: 'margin:18px 0 8px' }));
      body.appendChild(el('div', { class: 'table-wrap' }, [el('table', {}, [el('thead', {}, [el('tr', {}, ['Amount', 'Paid to', 'Status', 'Requested'].map((t) => el('th', { text: t })))]), wt])]));
    }
    if (d.fees.length) {
      const ft = el('tbody');
      const src = { profit: 'profit balance', wallet: 'wallet', admin: 'free (you)' };
      for (const f of d.fees) {
        ft.appendChild(el('tr', {}, [el('td', { class: 't-strong', text: f.source === 'admin' ? '—' : money(f.amount) }), el('td', { text: src[f.source] || f.source }), el('td', { text: `${fmtDay(f.periodStart)} → ${fmtDay(f.periodEnd)}` }), el('td', { class: 't-muted', text: dateTime(f.createdAt) })]));
      }
      body.appendChild(el('h3', { text: 'Monthly fee payments', style: 'margin:18px 0 8px' }));
      body.appendChild(el('div', { class: 'table-wrap' }, [el('table', {}, [el('thead', {}, [el('tr', {}, ['Amount', 'Paid from', 'Period', 'Date'].map((t) => el('th', { text: t })))]), ft])]));
    }
    modal({ title: `@${b.username}`, subtitle: 'Reseller bot', body, wide: true });
  }

  // ============================ BRANDS ============================
  // The owner's own extra shops: another bot, same products, stock and payment
  // accounts, own branding and own prices.
  let brandPeriod = 'today';
  async function brands() {
    loading();
    let d;
    try { d = await API.get('/brands'); } catch (e) { return mount(errorBox(e)); }
    const wrap = el('div');

    const reportBox = el('div');
    const drawReport = () => {
      const names = { main: 'PixelSub (main shop)', resellers: 'Reseller bots', api: 'Reseller API' };
      for (const b of d.brands) names[b.id] = b.shopName || '@' + b.username;
      const line = (name, s, strong) => el('tr', {}, [
        el('td', { class: 't-strong', text: name }),
        el('td', { text: num(s.orders) }),
        el('td', { text: money(s.sales) }),
        el('td', { text: money(s.cost) }),
        el('td', { text: s.resellerShare ? money(s.resellerShare) : '—' }),
        el('td', { class: s.profit >= 0 ? 'ok' : 'bad', style: strong ? 'font-size:16px' : '', text: money(s.profit) }),
      ]);
      const total = d.report.total[brandPeriod];
      const periods = [['today', 'Today'], ['month', 'This month'], ['all', 'All time']];
      reportBox.innerHTML = '';
      reportBox.appendChild(el('div', { class: 'card' }, [
        el('div', { class: 'card-head' }, [
          el('div', {}, [el('h3', { text: '📊 Sales & profit by brand' }), el('div', { class: 'sub', text: 'Profit = sales − product cost − resellers\' share' })]),
          el('div', { class: 'seg' }, periods.map(([k, t]) => el('button', { class: brandPeriod === k ? 'active' : '', text: t, onclick: () => { brandPeriod = k; drawReport(); } }))),
        ]),
        el('div', { class: 'table-wrap' }, [el('table', { class: 'table' }, [
          el('thead', {}, [el('tr', {}, ['Brand', 'Orders', 'Sales', 'Cost', 'Resellers\' share', 'Your profit'].map((t) => el('th', { text: t })))]),
          el('tbody', {}, [...d.report.rows.map((r) => line(names[r.key] || r.key, r[brandPeriod])), line('Total', total, true)]),
        ])]),
        total.missingCost ? el('div', { class: 'hint', style: 'margin-top:10px', text: `⚠️ ${num(total.missingCost)} sold item(s) have no cost saved, so profit looks higher than it is. Set the cost on the Products page.` }) : null,
      ]));
    };
    drawReport();
    wrap.appendChild(reportBox);

    const card = el('div', { class: 'card', style: 'margin-top:18px' }, [el('div', { class: 'card-head' }, [
      el('div', {}, [el('h3', { text: '🏪 Your brands' }), el('div', { class: 'sub', text: 'Each brand is its own Telegram bot. Products, stock and payments are shared with this shop.' })]),
      el('button', { class: 'btn btn-primary', text: '+ Add brand', onclick: addBrandModal }),
    ])]);
    if (!d.brands.length) card.appendChild(emptyState('🏪', 'No brands yet. Create a bot with @BotFather, then add its token here.'));
    else {
      card.appendChild(el('div', { class: 'table-wrap' }, [el('table', {}, [
        el('thead', {}, [el('tr', {}, ['Brand', 'Status', 'Customers', 'Price difference', ''].map((t) => el('th', { text: t })))]),
        el('tbody', {}, d.brands.map((b) => {
          const state = !b.isActive ? ['EXPIRED', 'off'] : b.running ? ['DELIVERED', 'running'] : ['FAILED', b.status === 'error' ? 'error' : 'stopped'];
          return el('tr', { style: 'cursor:pointer', onclick: () => brandDetail(b.id) }, [
            el('td', {}, [el('div', { class: 't-strong', text: b.shopName || '—' }), el('div', { class: 't-muted', text: '@' + b.username })]),
            el('td', {}, [el('span', { class: `badge ${state[0]}`, text: state[1] }), b.lastError && b.status === 'error' ? el('div', { class: 't-muted', style: 'font-size:11px;max-width:260px', text: truncate(b.lastError, 120) }) : null]),
            el('td', { text: num(b.customers) }),
            el('td', { text: `${b.markupPct > 0 ? '+' : ''}${b.markupPct}%` }),
            el('td', {}, [el('span', { class: 'hint', text: 'Prices & settings ›' })]),
          ]);
        })),
      ])]));
    }
    wrap.appendChild(card);
    mount(wrap);
  }

  function addBrandModal() {
    const body = el('div', { class: 'form-grid' }, [
      field('Bot API token (from @BotFather)', '<input id="br-token" type="password" placeholder="123456789:AAH…" autocomplete="off" />', true),
      field('Brand name', '<input id="br-name" placeholder="e.g. My Second Shop" />'),
      field('Support username', '<input id="br-support" placeholder="@yoursupport" />'),
      field('Channel link', '<input id="br-channel" placeholder="https://t.me/yourchannel" />', true),
      el('div', { class: 'hint full', text: 'The bot starts right away with all your products at this shop\'s prices. You can change prices, texts and logo after adding it.' }),
    ]);
    const save = el('button', { class: 'btn btn-primary', text: 'Add & start bot' });
    save.onclick = async () => {
      save.disabled = true; save.textContent = 'Checking token…';
      try {
        const r = await API.post('/brands', { token: $('#br-token').value, shopName: $('#br-name').value, supportUsername: $('#br-support').value, channelUrl: $('#br-channel').value });
        closeModal();
        toast(r.started ? `@${r.username} is live` : `@${r.username} added but not running: ${r.error || 'check the status'}`, r.started ? 'good' : 'bad');
        await brands();
        brandDetail(r.id);
      } catch (e) { toast(e.message, 'bad'); save.disabled = false; save.textContent = 'Add & start bot'; }
    };
    modal({ title: 'Add brand', subtitle: 'Another bot of yours, selling this shop\'s products', body, footer: [el('button', { class: 'btn btn-ghost', text: 'Cancel', onclick: closeModal }), save] });
  }

  async function brandDetail(id, tab = 'prices') {
    modal({ title: 'Brand', body: el('div', {}, [spinner()]), wide: true });
    let d;
    try { d = await API.get(`/brands/${id}`); } catch (e) { closeModal(); return toast(e.message, 'bad'); }
    const b = d.brand;
    const tabs = [['prices', '💲 Prices'], ['branding', '🎨 Name, links & texts'], ['bot', '🤖 Bot']];
    const body = el('div', {}, [
      el('div', { class: 'seg', style: 'margin-bottom:16px' }, tabs.map(([k, t]) => el('button', { class: tab === k ? 'active' : '', text: t, onclick: () => brandDetail(id, k) }))),
      tab === 'prices' ? brandPrices(d) : tab === 'branding' ? brandBranding(b) : brandBot(b),
    ]);
    modal({ title: b.shopName || '@' + b.username, subtitle: '@' + b.username, body, wide: true });
  }

  function brandPrices({ brand, products }) {
    const markup = el('input', { type: 'number', step: '0.1', min: '-90', max: '300', value: String(brand.markupPct) });
    const cents = (n) => Math.round(n * 100 + 1e-9) / 100;
    const rows = products.map((p) => {
      const price = el('input', { type: 'number', step: '0.01', min: '0.01', placeholder: 'auto', style: 'width:110px', value: p.fixedPrice ?? '' });
      const show = el('input', { type: 'checkbox', style: 'width:auto' });
      show.checked = !p.hidden;
      const final = el('td', { class: 't-strong' });
      const profit = el('td');
      // Same rule as the server: fixed price or shop price ± %, never below cost.
      const update = () => {
        const wanted = Number(price.value) > 0 ? cents(Number(price.value)) : cents(p.shopPrice * (1 + (Number(markup.value) || 0) / 100));
        const sell = Math.max(0.01, p.cost, wanted);
        final.textContent = money(sell) + (sell > wanted ? ' (raised to cost)' : '');
        profit.textContent = p.cost > 0 ? money(sell - p.cost) : 'no cost set';
        profit.className = p.cost > 0 ? (sell > p.cost ? 'ok' : 'bad') : 't-muted';
      };
      price.addEventListener('input', update);
      markup.addEventListener('input', update);
      update();
      return {
        p, price, show,
        tr: el('tr', {}, [
          el('td', {}, [el('div', { class: 't-strong', text: `${p.emoji || ''} ${p.name}` }), el('div', { class: 't-muted', style: 'font-size:11px', text: p.stock === null ? 'unlimited' : `${p.stock} in stock` })]),
          el('td', { text: p.cost > 0 ? money(p.cost) : '—' }), el('td', { text: money(p.shopPrice) }), el('td', {}, [price]), final, profit, el('td', {}, [show]),
        ]),
      };
    });
    const save = el('button', { class: 'btn btn-primary', text: 'Save prices' });
    save.onclick = async () => {
      save.disabled = true;
      try {
        await API.put(`/brands/${brand.id}/pricing`, {
          markupPct: Number(markup.value),
          prices: Object.fromEntries(rows.map((r) => [r.p.id, r.price.value])),
          hiddenProducts: rows.filter((r) => !r.show.checked).map((r) => r.p.id),
        });
        toast('Prices saved — live in the bot now'); closeModal(); brands();
      } catch (e) { toast(e.message, 'bad'); save.disabled = false; }
    };
    return el('div', {}, [
      el('div', { class: 'form-grid' }, [el('label', { class: 'field' }, [el('span', { text: 'Price difference for all products (%)' }), markup])]),
      el('div', { class: 'hint', style: 'margin:10px 0 14px', text: '0 = same as this shop, 10 = 10% higher, -5 = 5% lower. A price typed for one product wins over the %. A brand never sells below your cost.' }),
      el('div', { class: 'table-wrap' }, [el('table', { class: 'table' }, [
        el('thead', {}, [el('tr', {}, ['Product', 'Cost', 'Shop price', 'Own price', 'Customer pays', 'Profit each', 'Show'].map((t) => el('th', { text: t })))]),
        el('tbody', {}, rows.map((r) => r.tr)),
      ])]),
      el('div', { class: 'modal-foot' }, [save]),
    ]);
  }

  function brandBranding(b) {
    const inputs = {};
    const input = (key, label, { area, full, hint } = {}) => {
      inputs[key] = area ? el('textarea', { rows: '4' }) : el('input', { type: 'text' });
      inputs[key].value = b[key] || '';
      return el('label', { class: 'field' + (area || full ? ' full' : '') }, [el('span', { text: label }), inputs[key], hint ? el('div', { class: 'hint', text: hint }) : null]);
    };
    const file = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', style: 'display:none' });
    file.addEventListener('change', async () => {
      const f = file.files[0];
      if (!f) return;
      if (f.size > 500 * 1024) return toast('Image is too large (max 500 KB)', 'bad');
      try {
        const dataUrl = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(f); });
        await API.post(`/brands/${b.id}/logo`, { dataUrl });
        toast('Logo updated'); brandDetail(b.id, 'branding');
      } catch (e) { toast(e.message || 'Could not read that image', 'bad'); }
    });
    const save = el('button', { class: 'btn btn-primary', text: 'Save' });
    save.onclick = async () => {
      save.disabled = true;
      try {
        await API.put(`/brands/${b.id}/branding`, Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.value])));
        toast('Saved — live in the bot now'); closeModal(); brands();
      } catch (e) { toast(e.message, 'bad'); save.disabled = false; }
    };
    return el('div', {}, [
      el('div', { style: 'display:flex;align-items:center;gap:14px;margin-bottom:16px;flex-wrap:wrap' }, [
        b.logoUrl ? el('img', { src: b.logoUrl, alt: 'Logo', style: 'width:64px;height:64px;object-fit:cover;border-radius:12px' }) : null,
        el('button', { class: 'btn btn-sm', text: b.logoUrl ? 'Change logo' : 'Upload logo', onclick: () => file.click() }),
        b.logoUrl ? el('button', { class: 'btn btn-sm btn-ghost', text: 'Remove', onclick: async () => { try { await API.del(`/brands/${b.id}/logo`); brandDetail(b.id, 'branding'); } catch (e) { toast(e.message, 'bad'); } } }) : null,
        file, el('span', { class: 'hint', text: 'Shown above the welcome message' }),
      ]),
      el('div', { class: 'form-grid' }, [
        input('shopName', 'Brand name'), input('supportUsername', 'Support username'),
        input('channelUrl', 'Channel link'), input('websiteUrl', 'Website link'),
        input('extraContact', 'WhatsApp number or extra contact link', { full: true }),
        input('welcomeMessage', 'Welcome message', { area: true, hint: '{shop_name} becomes the brand name. **bold** and __italic__ work.' }),
        input('shopIntro', 'Text above the product list', { area: true }),
        input('supportText', 'Support text', { area: true }),
        input('faqText', 'FAQ', { area: true }),
        input('paidMessage', 'Payment confirmed message', { area: true }),
        el('div', { class: 'hint full', text: 'A text left empty shows this shop\'s own text, which may mention this shop\'s name.' }),
      ]),
      el('div', { class: 'modal-foot' }, [save]),
    ]);
  }

  function brandBot(b) {
    const act = async (fn, done) => { try { const r = await fn(); toast(r.started === false && done !== 'Switched off' ? (r.error || 'The bot did not start') : done, r.started === false && done !== 'Switched off' ? 'bad' : 'good'); closeModal(); brands(); } catch (e) { toast(e.message, 'bad'); } };
    const token = el('input', { type: 'password', placeholder: '123456789:AAH…', autocomplete: 'off' });
    return el('div', {}, [
      el('div', { class: 'kv' }, [
        el('div', { class: 'k', text: 'Bot' }), el('div', { class: 'v' }, [el('a', { href: `https://t.me/${b.username}`, target: '_blank', text: '@' + b.username })]),
        el('div', { class: 'k', text: 'Status' }), el('div', { class: 'v', text: !b.isActive ? 'switched off' : b.running ? 'running' : (b.lastError || b.status) }),
      ]),
      el('div', { style: 'margin-top:14px;display:flex;gap:10px;flex-wrap:wrap' }, [
        el('button', { class: `btn btn-sm ${b.isActive ? 'btn-danger' : 'btn-good'}`, text: b.isActive ? '⏸ Switch off' : '▶ Switch on', onclick: async () => {
          if (b.isActive && !(await confirmDialog({ title: `Switch off @${b.username}?`, message: 'It stops answering customers until you switch it on again.', confirmText: 'Switch off', danger: true }))) return;
          act(() => API.post(`/brands/${b.id}/active`, { active: !b.isActive }), b.isActive ? 'Switched off' : 'Bot started');
        } }),
        b.isActive ? el('button', { class: 'btn btn-sm', text: '↻ Restart', onclick: () => act(() => API.post(`/brands/${b.id}/restart`), 'Restarted') }) : null,
        el('button', { class: 'btn btn-sm btn-danger', text: '🗑 Delete', onclick: async () => {
          if (!(await confirmDialog({ title: `Delete @${b.username}?`, message: 'The bot stops and is removed. This cannot be undone.', confirmText: 'Delete', danger: true }))) return;
          act(() => API.del(`/brands/${b.id}`), 'Deleted');
        } }),
      ]),
      el('div', { style: 'margin-top:20px' }, [
        el('label', { class: 'switch' }, [
          el('input', { type: 'checkbox', checked: b.premiumEmoji ? 'checked' : null, onchange: async (e) => {
            const on = e.target.checked;
            try { await API.put(`/brands/${b.id}/branding`, { premiumEmoji: on }); b.premiumEmoji = on; toast(on ? 'Buttons now use premium emoji' : 'Buttons now use normal emoji'); }
            catch (err) { e.target.checked = !on; toast(err.message, 'bad'); }
          } }),
          el('span', { class: 'track' }), el('span', { text: 'Premium emoji on buttons' }),
        ]),
        el('div', { class: 'hint', style: 'margin-top:6px', text: 'Turn on only if the Telegram account that owns this bot has Telegram Premium. Otherwise the buttons show no emoji at all. Off = normal emoji.' }),
      ]),
      el('div', { class: 'form-grid', style: 'margin-top:20px' }, [
        el('label', { class: 'field full' }, [el('span', { text: 'New bot token (after revoking the old one in @BotFather)' }), el('div', { class: 'row-flex' }, [token, el('button', { class: 'btn btn-sm', text: 'Save token', onclick: () => act(() => API.post(`/brands/${b.id}/token`, { token: token.value }), 'Token updated') })])]),
      ]),
    ]);
  }

  function field(label, innerHTML, full) {
    const wrap = el('label', { class: 'field' + (full ? ' full' : '') });
    wrap.appendChild(el('span', { text: label }));
    wrap.insertAdjacentHTML('beforeend', innerHTML);
    return wrap;
  }
  function fmtDay(d) { return new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); }
  function subText(s) {
    const left = s.daysLeft >= 0 ? `${s.daysLeft} days left` : `${-s.daysLeft} days overdue`;
    const label = { free: '🎁 free period', active: '✅ paid', grace: '⚠️ payment due', closed: '⛔ closed for customers (unpaid)' }[s.status];
    return `${label} · until ${fmtDay(s.paidUntil)} (${left}) · ${money(s.fee)}/month`;
  }
  function emptyState(emoji, text) { return el('div', { class: 'empty' }, [el('span', { class: 'em', text: emoji }), el('div', { text })]); }
  function errorBox(e) { return el('div', { class: 'card' }, [emptyState('😕', e.message || 'Something went wrong')]); }
  function truncate(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
  function pager(data, go) {
    if (data.pages <= 1) return el('div');
    return el('div', { class: 'pager' }, [
      el('button', { class: 'btn btn-sm', text: '‹ Prev', disabled: data.page <= 1, onclick: () => go(data.page - 1) }),
      el('span', { text: `Page ${data.page} of ${data.pages} · ${num(data.total)} total` }),
      el('button', { class: 'btn btn-sm', text: 'Next ›', disabled: data.page >= data.pages, onclick: () => go(data.page + 1) }),
    ]);
  }

  return { dashboard, products, orders, users, referrals, broadcast, settings, apiKeys, suppliers, channel, rewards, resellerBots, brands };
})();
