import { InlineKeyboard } from 'grammy';
import config from '../config.js';
import { emojiHtml, UI } from '../emoji.js';
import { escapeHtml, money, num } from '../utils.js';
import { NETWORKS, networkOf } from '../payments/nowpayments.js';

// Screens of a NOWPayments order, paid straight from the chat: pick a coin and
// network, then send the exact amount to the address shown.

/** One button per network; `data(key)` is the callback of each. */
export function networkKeyboard(data, back) {
  const kb = new InlineKeyboard();
  for (const n of Object.values(NETWORKS)) {
    kb.text(n.label, data(n.key));
    if (n.coin === 'USDT') kb.icon(UI.usdt);
    kb.row();
  }
  return kb.text('⬅️ Back', back);
}

export const networkText = (title, price) =>
  `💎 <b>Choose a network</b>\n━━━━━━━━━━━━━━━\n\n${title}\n💵 <b>Price:</b> ${price}\n\n` +
  `👇 Pick the coin and network you will send from.`;

/** What is being paid for, for any kind of order. */
export const orderTitle = (order) =>
  order.kind === 'TOPUP'
    ? '💳 Wallet top-up'
    : (order.items || []).map((i) => `${emojiHtml(i.emoji)} ${escapeHtml(i.productName)} ×${i.quantity}`).join('\n');

/** Exact amount, network and address (the buttons in payKeyboard copy them too). */
export function cryptoInstructions(order, payMinutes = null) {
  const n = networkOf(order);
  return (
    `📤 <b>Send exactly:</b>\n<code>${escapeHtml(order.payAmount)}</code> ${n.coin}\n${config.nowpayments.feePaidByUser ? '<i>Payment fee included.</i>\n' : ''}\n` +
    `🌐 <b>Network:</b> ${n.chain}\n\n` +
    `📥 <b>Address:</b>\n<code>${escapeHtml(order.payAddress)}</code>\n\n` +
    (payMinutes ? `⏱️ Please pay within <b>${payMinutes} minutes</b>.\n\n` : '') +
    `⚠️ Send only <b>${n.coin}</b> on <b>${n.short}</b>. Another coin or network will be lost.\n` +
    `⚠️ Paying from an exchange (Binance, Bybit…)? Add its withdrawal fee on top, so the exact amount arrives.\n\n` +
    `🤖 Your payment is confirmed <b>automatically</b>. You can also tap <b>Check Payment Status</b> any time.`
  );
}

export function cryptoPayText(order, payMinutes = null) {
  return (
    `💎 <b>Pay with ${networkOf(order).label} ⚡ (Auto)</b>\n━━━━━━━━━━━━━━━\n\n` +
    `🧾 Order: <b>${escapeHtml(order.publicId)}</b>\n${orderTitle(order)}\n` +
    `💵 <b>Price:</b> ${money(num(order.amount), order.currency)}\n\n` +
    cryptoInstructions(order, payMinutes)
  );
}

export const tooSmallText = (key) =>
  `⚠️ <b>This amount is too small for ${NETWORKS[key].label}.</b>\n\nPlease choose another network or payment method, or pay a larger amount.`;
