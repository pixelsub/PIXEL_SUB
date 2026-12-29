import { InlineKeyboard } from 'grammy';
import { UI } from '../emoji.js';
import prisma from '../db.js';
import config from '../config.js';
import logger from '../logger.js';
import { money, num, escapeHtml } from '../utils.js';
import { runEpsInBackground } from './background.js';
import { createTopUpOrder, createManualTopUpOrder, notifyManualPending } from '../services/orders.js';
import { payKeyboard, manualPayKeyboard } from './keyboards.js';
import { cryptoPayText, networkKeyboard, networkText, tooSmallText } from './crypto_pay.js';
import { sendMessageSafe } from './delivery.js';
import { isEnabled as cryptoEnabled } from '../payments/cryptomus.js';
import { isEnabled as nowpaymentsEnabled } from '../payments/nowpayments.js';
import { isEnabled as epsEnabled, getBdtRate, toBdt } from '../payments/eps.js';

const providerEnabled = (p) => (p === 'NOWPAYMENTS' ? nowpaymentsEnabled() : p === 'EPS' ? epsEnabled() : cryptoEnabled());
import { setTxPrompt, clearTxPrompt, clearQtyPrompt } from './tx_prompt.js';
import { getWallet } from '../reseller/wallet.js';

const PRESETS = [5, 10, 25, 50, 100];

// Customer conversation state (custom amount entry).
const custState = new Map();
export function clearWalletState(id) { custState.delete(String(id)); }

async function walletSend(ctx, text, keyboard) {
  const opts = { parse_mode: 'HTML', reply_markup: keyboard, link_preview_options: { is_disabled: true } };
  if (ctx.callbackQuery?.message) {
    try { await ctx.editMessageText(text, opts); return; }
    catch (e) { if (!String(e.description || e.message).includes('not modified')) await ctx.reply(text, opts).catch(() => {}); return; }
  }
  await ctx.reply(text, opts);
}

export async function showWallet(ctx) {
  clearWalletState(ctx.from.id);
  const u = await getWallet(ctx.dbUser.id); // this bot's wallet
  const text =
    `💰 <b>Your Wallet</b>\n\n` +
    `💳 Balance: <b>${money(num(u.balance))}</b>\n` +
    `🧾 Total spent: <b>${money(num(u.totalSpent))}</b>\n\n` +
    `Top up and pay instantly from your balance.`;
  const kb = new InlineKeyboard()
    .text('Top Up Balance', 'w:topup').icon(UI.card)
    .row()
    .text('🏠 Main Menu', 'menu');
  await walletSend(ctx, text, kb);
}

function amountKeyboard(prefix, includeCustom = true) {
  const kb = new InlineKeyboard();
  PRESETS.forEach((a, i) => {
    kb.text(money(a), `${prefix}:${a}`);
    if ((i + 1) % 3 === 0) kb.row();
  });
  kb.row();
  if (includeCustom) kb.text('✏️ Custom amount', `${prefix}custom`).row();
  kb.text('⬅️ Wallet', 'balance');
  return kb;
}

async function showTopUp(ctx) {
  const hasManual = config.manualMethods.length > 0;
  if (!hasManual && !(await cryptoEnabled()) && !(await nowpaymentsEnabled()) && !(await epsEnabled())) {
    return walletSend(ctx, '💳 <b>Top Up Wallet</b>\n\n⏸️ Top-ups are paused right now. Please check back soon.', new InlineKeyboard().text('⬅️ Wallet', 'balance'));
  }
  const text = hasManual
    ? '💳 <b>Top Up Wallet</b>\n\nChoose an amount, then pick your payment method:'
    : '💳 <b>Top Up Wallet</b>\n\nChoose an amount to add with crypto:';
  await walletSend(ctx, text, amountKeyboard('w:tu'));
}
// Credit requests are disabled. Handlers stay registered only so old chat
// buttons get a clear answer instead of silently doing nothing.
async function showRequest(ctx) {
  clearWalletState(ctx.from.id);
  await walletSend(ctx, '🙋 <b>Credit requests are currently unavailable.</b>\n\nPlease top up your wallet instead.', new InlineKeyboard().text('⬅️ Wallet', 'balance'));
}

// Custom amounts arrive as plain text, not a button press — there is no
// callback query to answer then, and grammY throws synchronously for that.
async function ack(ctx, text) {
  if (!ctx.callbackQuery) return;
  await ctx.answerCallbackQuery(text ? { text } : undefined).catch(() => {});
}

async function startTopUp(ctx, amount, provider = 'CRYPTOMUS', network = undefined) {
  if (provider === 'EPS') return runEpsInBackground(ctx, () => createTopUp(ctx, amount, provider));
  if (provider === 'NOWPAYMENTS' && !network && (await nowpaymentsEnabled())) {
    await ack(ctx);
    return walletSend(ctx, networkText('💳 Wallet top-up', money(amount)), networkKeyboard((n) => `w:tug:${amount}:${n}`, 'w:topup'));
  }
  return createTopUp(ctx, amount, provider, network);
}

async function createTopUp(ctx, amount, provider, network) {
  // Old Crypto buttons stay in chats after the admin switches crypto off.
  if (!(await providerEnabled(provider))) {
    if (ctx.callbackQuery) {
      return ctx.answerCallbackQuery({ text: 'Crypto payment is turned off right now. Please choose another payment method.', show_alert: true }).catch(() => {});
    }
    return walletSend(ctx, '⏸️ Crypto payment is turned off right now. Please choose another payment method.', new InlineKeyboard().text('⬅️ Wallet', 'balance'));
  }
  await ack(ctx, 'Creating invoice…');
  let result;
  try {
    result = await createTopUpOrder({ user: ctx.dbUser, amount, provider, network });
  } catch (e) {
    if (e.code === 'AMOUNT_TOO_SMALL') return walletSend(ctx, tooSmallText(network), new InlineKeyboard().text('⬅️ Back', `w:tun:${amount}`));
    logger.error({ err: e.message }, 'top-up failed');
    return walletSend(ctx, '⚠️ Could not create the top-up invoice. Please try again shortly.', new InlineKeyboard().text('⬅️ Wallet', 'balance'));
  }
  const { order } = result;
  if (provider === 'EPS') {
    return walletSend(ctx,
      `💳 <b>Top Up ${money(num(order.amount))}</b>\n` +
      `🧾 <code>${escapeHtml(order.publicId)}</code>\n\n` +
      `🇧🇩 You pay: <b>${money(Number(order.payAmount), 'BDT')}</b>\n\n` +
      `Tap <b>Pay Now</b> to pay with bKash, Nagad, Rocket, card or internet banking. Your balance updates <b>automatically</b> within a minute of paying — just come back to this chat. ⚡`,
      payKeyboard(order));
  }
  if (provider === 'NOWPAYMENTS') {
    return walletSend(ctx, cryptoPayText(order, result.payMinutes), payKeyboard(order));
  }
  const text =
    `💳 <b>Top Up ${money(num(order.amount))}</b>\n` +
    `🧾 <code>${escapeHtml(order.publicId)}</code>\n\n` +
    `Tap <b>Pay Now</b> to pay with crypto. Your balance updates <b>automatically</b> once the payment confirms. ⚡`;
  await walletSend(ctx, text, payKeyboard(order));
}

async function startManualTopUp(ctx, method, amount) {
  const m = config.manualMethod(method);
  if (!m) {
    return ctx.answerCallbackQuery({ text: 'Payment method unavailable.', show_alert: true }).catch(() => {});
  }
  const auto =
    (m.key === 'BINANCE' && Boolean(config.binance.apiKey && config.binance.apiSecret && config.binance.payId)) ||
    (m.key === 'BYBIT'   && Boolean(config.bybit.apiKey   && config.bybit.apiSecret   && config.bybit.uid));

  await ack(ctx, 'Creating order…');
  let result;
  try {
    result = await createManualTopUpOrder({ user: ctx.dbUser, amount, method: m.key });
  } catch (e) {
    logger.error({ err: e.message, method: m.key }, 'manual top-up failed');
    return walletSend(ctx, '⚠️ Could not create the top-up order. Please try again shortly.', new InlineKeyboard().text('⬅️ Wallet', 'balance'));
  }
  const { order } = result;

  if (auto) {
    // Arm the tx-id prompt so the customer can paste their transaction id after paying.
    setTxPrompt(ctx.from.id, order.id);
    const text =
      `${m.emoji} <b>Top Up ${money(num(order.amount))} via ${escapeHtml(m.label)} ⚡ (Auto)</b>\n` +
      `━━━━━━━━━━━━━━━\n\n` +
      `💵 Send exactly: <b>${money(num(order.amount))}</b>\n` +
      `🆔 ${escapeHtml(m.idLabel)}: <code>${escapeHtml(m.payId)}</code>\n` +
      `🧾 Order: <b>${escapeHtml(order.publicId)}</b>\n\n` +
      `⏰ Session expires in ${config.shop.orderExpiryMin} minutes.\n\n` +
      `━━━━━━━━━━━━━━━\n` +
      `⚡ <b>AUTOMATIC VERIFICATION</b>\n` +
      `━━━━━━━━━━━━━━━\n\n` +
      `After sending, open the payment in your <b>${escapeHtml(m.label)} app</b>, copy the ` +
      `<b>Transaction ID</b>, and <b>send it here as a message</b>.\n\n` +
      `🤖 We verify instantly and credit your wallet — no waiting for staff. ✅`;
    await walletSend(ctx, text, manualPayKeyboard(order, { autoVerify: true, payId: m.payId, idLabel: m.idLabel }));
  } else {
    const text =
      `${m.emoji} <b>Top Up ${money(num(order.amount))} via ${escapeHtml(m.label)}</b>\n` +
      `━━━━━━━━━━━━━━━\n\n` +
      `💵 Send exactly: <b>${money(num(order.amount))}</b>\n` +
      `🆔 ${escapeHtml(m.idLabel)}: <code>${escapeHtml(m.payId)}</code>\n` +
      `🧾 Order: <b>${escapeHtml(order.publicId)}</b>\n\n` +
      `After sending, tap <b>"I've Paid"</b> below. Your balance is credited once ` +
      `our team verifies it. ⚡`;
    await walletSend(ctx, text, manualPayKeyboard(order, { autoVerify: false, payId: m.payId, idLabel: m.idLabel }));
  }
}

async function createCreditRequest(ctx, amount) {
  const u = ctx.dbUser;
  const req = await prisma.creditRequest.create({
    data: { userId: u.id, telegramId: u.telegramId, username: u.username || null, amount, note: '', status: 'PENDING' },
  });
  // Notify admins with approve/decline buttons.
  const name = u.username ? '@' + u.username : (u.firstName || 'User');
  const adminText =
    `🙋 <b>Credit Request</b>\n\n` +
    `👤 ${escapeHtml(name)} (<code>${u.telegramId}</code>)\n` +
    `💰 Amount: <b>${money(amount)}</b>\n` +
    `🆔 Request #${req.id}`;
  const kb = new InlineKeyboard().text('Approve', `a:crok:${req.id}`).icon(UI.check).text('Decline', `a:crno:${req.id}`).icon(UI.cross);
  for (const id of config.telegram.adminIds) {
    await sendMessageSafe(id, adminText, { reply_markup: kb });
  }
  await walletSend(
    ctx,
    `✅ <b>Request sent!</b>\n\nYou asked for <b>${money(amount)}</b> in store credit. Our team will review it shortly and you'll get a message here. 🙌`,
    new InlineKeyboard().text('⬅️ Wallet', 'balance').text('🏠 Menu', 'menu')
  );
}

// Preset buttons and typed custom amounts both end up here, so a custom amount
// gets the same payment-method choice as a preset one.
async function chooseTopUpMethod(ctx, amount) {
  const hasCrypto = await cryptoEnabled();
  const hasNow = await nowpaymentsEnabled();
  const hasEps = await epsEnabled();
  const manual = config.manualMethods;

  // More than one way to pay → let the customer choose.
  if ((hasCrypto ? 1 : 0) + (hasNow ? 1 : 0) + (hasEps ? 1 : 0) + manual.length > 1) {
    await ack(ctx);
    const kb = new InlineKeyboard();
    if (hasCrypto) kb.text('Crypto ⚡ (Auto)', `w:tuc:${amount}`).icon(UI.usdt).row();
    if (hasNow) kb.text('USDT / LTC ⚡ (Auto)', `w:tun:${amount}`).icon(UI.usdt).row();
    if (hasEps) kb.text(`🇧🇩 ${money(toBdt(amount, await getBdtRate()), 'BDT')} bKash/Nagad/Card ⚡ (Auto)`, `w:tue:${amount}`).row();
    for (const m of manual) {
      const isAuto =
        (m.key === 'BINANCE' && config.binanceAutoVerify) ||
        (m.key === 'BYBIT'   && config.bybitAutoVerify);
      const iconId = UI.method[m.key];
      const lead = iconId ? '' : `${m.emoji} `;
      const label = isAuto
        ? `${lead}${m.label} ⚡ (Auto)`
        : `${lead}${m.label} (manual)`;
      kb.text(label, `w:mt:${m.key}:${amount}`);
      if (iconId) kb.icon(iconId);
      kb.row();
    }
    kb.text('⬅️ Back', 'w:topup');
    await walletSend(ctx, `💳 <b>Top Up ${money(amount)}</b>\n\nChoose your payment method:`, kb);
  } else if (!hasCrypto && !hasNow && !hasEps && manual.length === 1) {
    await startManualTopUp(ctx, manual[0].key, amount);
  } else {
    await startTopUp(ctx, amount, hasEps ? 'EPS' : hasNow ? 'NOWPAYMENTS' : 'CRYPTOMUS');
  }
}

// Handle a text message when the customer is entering a custom amount.
export async function handleWalletText(ctx) {
  const st = custState.get(String(ctx.from.id));
  if (!st) return false;
  const amount = parseFloat(String(ctx.message.text).replace(',', '.').replace(/[^\d.]/g, ''));
  if (!(amount > 0)) {
    await ctx.reply('❌ Please send a valid amount, e.g. 15');
    return true;
  }
  if (amount > 100000) { await ctx.reply('❌ That amount is too large.'); return true; }
  clearWalletState(ctx.from.id);
  if (st === 'topup') await chooseTopUpMethod(ctx, +amount.toFixed(2));
  else if (st === 'request') await showRequest(ctx);
  return true;
}

export function registerWalletHandlers(bot) {
  bot.callbackQuery('w:topup', async (ctx) => { await ctx.answerCallbackQuery().catch(() => {}); await showTopUp(ctx); });
  bot.callbackQuery('w:req', async (ctx) => { await ctx.answerCallbackQuery().catch(() => {}); await showRequest(ctx); });
  bot.callbackQuery('w:tucustom', async (ctx) => {
    // Stale prompts (tx id / quantity) are checked first in the text handler
    // and would swallow the amount the customer types.
    clearTxPrompt(ctx.from.id);
    clearQtyPrompt(ctx.from.id);
    custState.set(String(ctx.from.id), 'topup');
    await ctx.answerCallbackQuery().catch(() => {});
    await walletSend(ctx, '✏️ Send the <b>amount</b> you want to top up (e.g. 15):', new InlineKeyboard().text('⬅️ Wallet', 'balance'));
  });
  bot.callbackQuery('w:rqcustom', async (ctx) => { await ctx.answerCallbackQuery().catch(() => {}); await showRequest(ctx); });
  bot.callbackQuery(/^w:tu:(\d+(?:\.\d+)?)$/, async (ctx) => {
    await chooseTopUpMethod(ctx, parseFloat(ctx.match[1]));
  });
  // Direct crypto top-up (after method picker)
  bot.callbackQuery(/^w:tuc:(\d+(?:\.\d+)?)$/, async (ctx) => { await startTopUp(ctx, parseFloat(ctx.match[1])); });
  bot.callbackQuery(/^w:tun:(\d+(?:\.\d+)?)$/, async (ctx) => { await startTopUp(ctx, parseFloat(ctx.match[1]), 'NOWPAYMENTS'); });
  bot.callbackQuery(/^w:tug:(\d+(?:\.\d+)?):(bep20|trc20|ltc)$/, async (ctx) => { await startTopUp(ctx, parseFloat(ctx.match[1]), 'NOWPAYMENTS', ctx.match[2]); });
  bot.callbackQuery(/^w:tue:(\d+(?:\.\d+)?)$/, async (ctx) => { await startTopUp(ctx, parseFloat(ctx.match[1]), 'EPS'); });
  // Manual top-up for a specific method
  bot.callbackQuery(/^w:mt:([A-Z]+):(\d+(?:\.\d+)?)$/, async (ctx) => { await startManualTopUp(ctx, ctx.match[1], parseFloat(ctx.match[2])); });
  // Legacy Binance-only top-up button still live in older chat messages.
  bot.callbackQuery(/^w:bt:(\d+(?:\.\d+)?)$/, async (ctx) => { await startManualTopUp(ctx, 'BINANCE', parseFloat(ctx.match[1])); });
  bot.callbackQuery(/^w:rq:(\d+(?:\.\d+)?)$/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await showRequest(ctx);
  });
}
