import { InlineKeyboard } from 'grammy';
import { parseEmoji, UI } from '../emoji.js';
import { money, num } from '../utils.js';
import config from '../config.js';
import { toBdt } from '../payments/eps.js';
import { currentTenant } from '../reseller/context.js';

// Shown under NOWPayments invoices. Exchanges deduct their withdrawal fee from
// what is sent, which is what makes payments land "partially paid".
export const NOWPAYMENTS_FEE_NOTE =
  `\n\n⚠️ <b>Important:</b> send the <b>exact crypto amount</b> shown on the payment page. ` +
  `Paying from an exchange (Binance, Bybit…)? Its withdrawal fee is taken from what you send — ` +
  `add that fee on top so the full amount arrives, or the payment will be marked incomplete.` +
  (config.nowpayments.feePaidByUser ? ` The rate is locked for about 10 minutes, so pay promptly.` : '');

const cryptomusConfigured = () => Boolean(config.cryptomus.merchantId && config.cryptomus.paymentKey);

export function mainMenuKeyboard(isAdmin = false, { referral = true, owner = false } = {}) {
  const kb = new InlineKeyboard()
    .text('Shop', 'shop').icon(UI.shop)
    .row();
  // A reseller's bot: their own links, and no Invite & Earn / Reseller API.
  const tenant = currentTenant();
  if (tenant) {
    if (tenant.websiteUrl) kb.url('🌐 Website', tenant.websiteUrl).row();
    kb
      .text('My Orders', 'orders').icon(UI.box)
      .text('Balance', 'balance').icon(UI.wallet)
      .row()
      .text('Support', 'support').icon(UI.support)
      .text('ℹ️ FAQ', 'faq');
    if (tenant.channelUrl) kb.row().url('📢 Our Channel', tenant.channelUrl);
    // Only the bot's owner sees this (their store admin panel).
    if (owner) kb.row().text('Admin Panel', 'rpanel').icon(UI.shield);
    return kb;
  }
  // Full-width link under Shop. Shown only when WEBSITE_URL is set.
  if (config.websiteUrl) kb.url('🌐 Buy in website', config.websiteUrl).row();
  kb
    .text('My Orders', 'orders').icon(UI.box)
    .text('Balance', 'balance').icon(UI.wallet)
    .row()
    .text('Support', 'support').icon(UI.support)
    .text('ℹ️ FAQ', 'faq')
    .row();
  // Invite & Earn only while the admin has the referral program switched on.
  if (referral) kb.text('🎁 Invite & Earn', 'ref');
  kb.text('🔌 Reseller API', 'rapi');
  kb.row().text('🚀 Launch Your Own Store', 'store');
  if (isAdmin) kb.row().text('Admin Panel', 'a:menu').icon(UI.shield);
  return kb;
}

// Product list: one per row. Telegram cannot colour a button, so stock state
// is carried by a marker and by position — sold-out items sort to the bottom
// in getActiveProducts, so the first thing a customer meets is buyable.
// Entries may be groups ({ isGroup, items, ... }) — a folder such as
// "ChatGPT" holding several products; tapping one opens its list.
export function shopKeyboard(products, { inGroup = false } = {}) {
  const kb = new InlineKeyboard();
  for (const p of products) {
    if (p.isGroup) {
      const gAvailable = p.items.some((i) => !i.usesStock || i.available > 0);
      const from = Math.min(...p.items.map((i) => num(i.price)));
      const { char: gChar, id: gId } = parseEmoji(p.emoji);
      kb.text(`${gId ? '' : `${gChar} `}${p.name} | from ${money(from)} | ${p.items.length} options`, `g:${p.id}`);
      if (gId) kb.icon(gId);
      kb.style(gAvailable ? 'success' : 'danger').row();
      continue;
    }
    const available = !p.usesStock || p.available > 0;
    const tail = !p.usesStock
      ? '♾️'
      : available
        ? `📦 ${p.available}`
        : 'Out of stock';
    // A premium emoji becomes the button's icon; the label then drops the
    // plain character so it is not shown twice.
    const { char, id } = parseEmoji(p.emoji);
    kb.text(`${id ? '' : `${char} `}${p.name} | ${money(num(p.price))} | ${tail}`, `p:${p.id}`);
    if (id) kb.icon(id);
    kb.style(available ? 'success' : 'danger').row();
  }
  if (inGroup) kb.text('⬅️ Back to Shop', 'shop').text('🏠 Menu', 'menu');
  else kb.text('🏠 Main Menu', 'menu');
  return kb;
}

// Quantities offered as one-tap buttons. Anything else is typed in via Custom.
const QTY_PRESETS = [1, 2, 3, 5];

// Step 1 of checkout: pick how many. Tapping a quantity moves on to the
// payment step rather than re-rendering this page, so the two decisions stay
// separate and the keyboard never gets long enough to scroll.
export function qtyKeyboard(product, maxQty) {
  const kb = new InlineKeyboard();
  // A preset above maxQty would only earn an "only N left" error at
  // checkout, so it is never offered.
  const presets = QTY_PRESETS.filter((n) => n <= maxQty);
  for (const n of presets) kb.text(String(n), `q:${product.id}:${n}`);
  kb.row();
  // Skip Custom when the presets already cover every buyable quantity
  // (maxQty 3 or less), since there would be nothing left to type.
  if (presets.length !== maxQty) kb.text('✏️ Custom', `qc:${product.id}`).row();
  kb.text('⬅️ Back to Shop', 'shop').text('🏠 Menu', 'menu');
  return kb;
}

// Step 2 of checkout: one row per payment method, priced for the chosen qty.
export function paymentKeyboard(product, qty, maxQty, opts = {}) {
  const kb = new InlineKeyboard();
  const total = num(product.price) * qty;
  // Only show Crypto when Cryptomus is configured and not switched off by the
  // admin (callers pass opts.crypto from cryptomus.isEnabled()). "(Auto)" is
  // not decoration — it appears only where payment truly confirms itself.
  if (opts.crypto ?? cryptomusConfigured()) {
    kb.text(`Pay ${money(total)} with Crypto ⚡ (Auto)`, `checkout:${product.id}:${qty}`).icon(UI.usdt).row();
  }
  // NOWPayments: second hosted-crypto option (opts.nowpayments from nowpayments.isEnabled()).
  if (opts.nowpayments) {
    kb.text(`Pay ${money(total)} with NOWPayments ⚡ (Auto)`, `npchk:${product.id}:${qty}`).icon(UI.usdt).row();
  }
  // EPS: BDT payment (opts.eps = { rate } when eps.isEnabled()).
  if (opts.eps) {
    kb.text(`🇧🇩 Pay ${money(toBdt(+total.toFixed(2), opts.eps.rate), 'BDT')} with bKash/Nagad/Card ⚡ (Auto)`, `epschk:${product.id}:${qty}`).row();
  }
  // One button per manually-verified method (Binance, Bybit, …).
  for (const m of config.manualMethods) {
    const auto = (m.key === 'BINANCE' && config.binanceAutoVerify) || (m.key === 'BYBIT' && config.bybitAutoVerify);
    // A premium icon replaces the plain emoji in the label.
    const iconId = UI.method[m.key];
    const lead = iconId ? '' : `${m.emoji} `;
    const label = auto
      ? `${lead}Pay ${money(total)} with ${m.label} ⚡ (Auto)`
      : `${lead}Pay ${money(total)} with ${m.label}`;
    kb.text(label, `mchk:${m.key}:${product.id}:${qty}`);
    if (iconId) kb.icon(iconId);
    kb.row();
  }
  // Offer wallet payment when the customer has enough balance.
  if (opts.balance !== undefined && opts.balance >= total) {
    kb.text(`Pay ${money(total)} with Balance`, `paybal:${product.id}:${qty}`).icon(UI.wallet).row();
  }
  // The quantity control lives here rather than on its own screen, so the
  // common case (one unit) costs no extra tap. Doubles as a readout.
  if (maxQty > 1) kb.text(`🔢 Quantity: ${qty} — tap to change`, `pq:${product.id}`).row();
  kb.text('⬅️ Back to Shop', 'shop').text('🏠 Menu', 'menu');
  return kb;
}

// Shown after a manually-verified order is created.
export function manualPayKeyboard(order, { autoVerify = false, payId = '', idLabel = 'ID' } = {}) {
  const kb = new InlineKeyboard();
  // Telegram's copy_text button puts the id straight on the clipboard, so the
  // customer never has to select it by hand on a phone.
  if (payId) kb.copyText(`📋 Copy ${idLabel}`, String(payId)).row();
  if (autoVerify) {
    // The prompt is already armed — this only re-arms it if they navigated away.
    kb.text('🧾 Paste Transaction ID', `mpaid:${order.id}`).row();
  } else {
    kb.text("I've Paid — Notify Admin", `mpaid:${order.id}`).icon(UI.check).row();
  }
  kb.text('Cancel Order', `mcancel:${order.id}`).icon(UI.cross).text('🏠 Menu', 'menu');
  return kb;
}

export function payKeyboard(order) {
  const kb = new InlineKeyboard();
  if (order.payUrl) kb.url('💎 Pay Now', order.payUrl).row();
  kb.text('🔄 Check Payment Status', `check:${order.id}`).row();
  kb.text('Cancel Order', `cancel:${order.id}`).icon(UI.cross).text('🏠 Menu', 'menu');
  return kb;
}

export function ordersKeyboard(orders) {
  const kb = new InlineKeyboard();
  for (const o of orders) {
    const emoji = statusEmoji(o.status);
    kb.text(`${emoji} ${o.publicId} — ${money(num(o.amount), o.currency)}`, `order:${o.id}`).row();
  }
  kb.text('🏠 Main Menu', 'menu');
  return kb;
}

export function orderDetailKeyboard(order) {
  const kb = new InlineKeyboard();
  if (order.status === 'PENDING' && order.payUrl) {
    kb.url('💎 Pay Now', order.payUrl).row();
  kb.text('🔄 Check Payment Status', `check:${order.id}`).row();
  }
  kb.text('⬅️ My Orders', 'orders').text('🏠 Menu', 'menu');
  return kb;
}

export function backMenuKeyboard() {
  return new InlineKeyboard().text('🏠 Main Menu', 'menu');
}

// Shown while the customer is typing a custom quantity.
export function qtyPromptKeyboard(productId) {
  return new InlineKeyboard().text('⬅️ Back', `pq:${productId}`).text('🏠 Menu', 'menu');
}
// A reseller's own contact buttons (their bot never shows the shop's contacts).
function resellerContactButtons(kb, t) {
  const handle = String(t.supportUsername || '').replace(/^@/, '').trim();
  if (handle) kb.url('💬 Contact Support', `https://t.me/${handle}`).row();
  const extra = String(t.extraContact || '').trim();
  if (/^https?:\/\//i.test(extra)) kb.url('📞 Contact', extra).row();
  else if (/^\+?\d{8,15}$/.test(extra.replace(/[\s-]/g, ''))) kb.url('WhatsApp', `https://wa.me/${extra.replace(/[^\d]/g, '')}`).icon(UI.phone).row();
  if (t.channelUrl) kb.url('📢 Our Channel', t.channelUrl).row();
  return kb;
}

export function supportKeyboard() {
  const kb = new InlineKeyboard();
  const tenant = currentTenant();
  if (tenant) return resellerContactButtons(kb, tenant).text('🏠 Main Menu', 'menu');
  if (config.telegram.supportTelegramId) {
    kb.url('💬 Contact Support', `tg://user?id=${config.telegram.supportTelegramId}`).row();
  } else if (config.telegram.supportUsername) {
    kb.url('💬 Chat with Admin', `https://t.me/${config.telegram.supportUsername}`).row();
  }
  if (config.telegram.whatsapp) {
    kb.url('WhatsApp Admin', `https://wa.me/${config.telegram.whatsapp}`).icon(UI.phone).row();
  }
  kb.text('🏠 Main Menu', 'menu');
  return kb;
}

export function statusEmoji(status) {
  return (
    {
      PENDING: '⏳',
      PAID: '💵',
      DELIVERED: '✅',
      CANCELLED: '❌',
      EXPIRED: '⌛',
      REFUNDED: '↩️',
      FAILED: '⚠️',
    }[status] || '•'
  );
}
