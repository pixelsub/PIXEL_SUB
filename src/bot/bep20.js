import { escapeHtml } from '../utils.js';

// Payment details of a NOWPayments order, paid straight from the chat: exact
// amount, network and address (the buttons in payKeyboard copy them too).
export function bep20Instructions(order, payMinutes = null) {
  return (
    `📤 <b>Send exactly:</b>\n<code>${escapeHtml(order.payAmount)}</code> USDT\n\n` +
    `🌐 <b>Network:</b> BNB Smart Chain (BEP20)\n\n` +
    `📥 <b>Address:</b>\n<code>${escapeHtml(order.payAddress)}</code>\n\n` +
    (payMinutes ? `⏱️ Please pay within <b>${payMinutes} minutes</b>.\n\n` : '') +
    `⚠️ Send only <b>USDT</b> on <b>BEP20</b>. Another coin or network will be lost.\n` +
    `⚠️ Paying from an exchange (Binance, Bybit…)? Add its withdrawal fee on top, so the exact amount arrives.\n\n` +
    `🤖 Your payment is confirmed <b>automatically</b>. You can also tap <b>Check Payment Status</b> any time.`
  );
}

export const BEP20_TOO_SMALL =
  '⚠️ <b>This amount is too small for USDT (BEP20).</b>\n\nPlease choose another payment method, or pay a larger amount.';
