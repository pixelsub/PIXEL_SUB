import { InlineKeyboard } from 'grammy';
import prisma from '../db.js';
import { emojiHtml, UI } from '../emoji.js';
import logger from '../logger.js';
import config from '../config.js';
import { money, num, escapeHtml, dhakaTime } from '../utils.js';
import { getSetting, render } from '../services/settings.js';
import { isEnabled as cryptoEnabled } from '../payments/cryptomus.js';
import { isEnabled as nowpaymentsEnabled, NETWORKS } from '../payments/nowpayments.js';
import { isEnabled as epsEnabled, getBdtRate } from '../payments/eps.js';
import { runEpsInBackground } from './background.js';
import { cryptoInstructions, cryptoPayText, networkKeyboard, networkText, orderTitle, tooSmallText } from './crypto_pay.js';
import { createOrder, changeNetwork, createManualOrder, notifyManualPending, reconcileOrder, payWithBalance, verifyBinanceByReference, verifyBybitByReference } from '../services/orders.js';
import { showWallet, handleWalletText, clearWalletState } from './wallet.js';
import { getWallet } from '../reseller/wallet.js';
import { setTxPrompt, getTxPrompt, clearTxPrompt, qtyPrompt, clearQtyPrompt } from './tx_prompt.js';
import {
  mainMenuKeyboard,
  shopKeyboard,
  qtyKeyboard,
  paymentKeyboard,
  payKeyboard,
  manualPayKeyboard,
  ordersKeyboard,
  orderDetailKeyboard,
  supportKeyboard,
  backMenuKeyboard,
  qtyPromptKeyboard,
  statusEmoji,
} from './keyboards.js';
import { showAdminMenu } from './admin.js';
import { RULES, parseReferralPayload, referralLink, registerReferral, referralStats, isReferralBlocked, isReferralProgramEnabled } from '../services/referrals.js';
import { STOCK_COUNT, stockOf } from '../services/stock.js';
import { currentTenant, applyTenantPricing, hiddenProductIds, resellerLogoUrl } from '../reseller/context.js';

// ---------- helpers ----------

async function smartSend(ctx, text, keyboard, { previewUrl = null } = {}) {
  const opts = {
    parse_mode: 'HTML',
    reply_markup: keyboard,
    // previewUrl shows an image (a reseller's logo) above the text while the
    // message stays a normal, editable text message.
    link_preview_options: previewUrl
      ? { url: previewUrl, show_above_text: true, prefer_large_media: true }
      : { is_disabled: true },
  };
  // If triggered from a button, edit in place for a smooth feel.
  if (ctx.callbackQuery?.message) {
    try {
      await ctx.editMessageText(text, opts);
      return;
    } catch (e) {
      // e.g. "message is not modified" or too old — fall through to a fresh send
      if (!String(e.description || e.message).includes('message is not modified')) {
        await ctx.reply(text, opts).catch(() => {});
      }
      return;
    }
  }
  await ctx.reply(text, opts);
}

// A product is buyable when it is unlimited, or has unsold stock left.
const inStock = (p) => !p.usesStock || p.available > 0;

async function getActiveProducts() {
  const products = await prisma.product.findMany({
    where: { isActive: true },
    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    include: STOCK_COUNT,
  });
  // In a reseller's bot: their hidden products drop out, prices are theirs.
  const tenant = currentTenant();
  const hidden = hiddenProductIds(tenant);
  return products
    .filter((p) => !hidden.has(p.id))
    .map((p) => applyTenantPricing({ ...p, available: stockOf(p) }, tenant))
    // Sold-out items sink to the bottom so customers meet what they can
    // actually buy first. Array#sort is stable, so the configured sortOrder
    // still decides the order inside each group.
    .sort((a, b) => Number(inStock(b)) - Number(inStock(a)));
}

async function getProductWithStock(id) {
  const p = await prisma.product.findUnique({
    where: { id },
    include: STOCK_COUNT,
  });
  if (!p) return null;
  const tenant = currentTenant();
  if (hiddenProductIds(tenant).has(p.id)) return null;
  return applyTenantPricing({ ...p, available: stockOf(p) }, tenant);
}

async function showMainMenu(ctx) {
  clearWalletState(ctx.from.id);
  clearTxPrompt(ctx.from.id);
  clearQtyPrompt(ctx.from.id);
  // Admins get their control panel straight from /start.
  if (ctx.isAdmin) return showAdminMenu(ctx);
  const shopName = await getSetting('shop_name');
  const welcome = render(await getSetting('welcome_message'), { shop_name: shopName });
  const tenant = currentTenant();
  if (tenant) return smartSend(ctx, welcome, mainMenuKeyboard(false, { owner: Boolean(ctx.isResellerOwner) }), { previewUrl: resellerLogoUrl(tenant) });
  await smartSend(ctx, welcome, mainMenuKeyboard(false, { referral: await isReferralProgramEnabled() }));
}

// Shop list = products without a group + one entry per group (category) that
// has at least one active product. Products inside a group only show up after
// tapping the group.
async function getShopEntries() {
  const [products, cats] = await Promise.all([getActiveProducts(), prisma.category.findMany()]);
  const byId = new Map(cats.map((c) => [c.id, c]));
  const loose = [];
  const groups = new Map();
  for (const p of products) {
    const c = p.categoryId ? byId.get(p.categoryId) : null;
    if (!c) { loose.push(p); continue; }
    if (!groups.has(c.id)) groups.set(c.id, { isGroup: true, id: c.id, name: c.name, emoji: c.emoji, sortOrder: c.sortOrder, items: [] });
    groups.get(c.id).items.push(p);
  }
  const entryInStock = (e) => (e.isGroup ? e.items.some(inStock) : inStock(e));
  return [...loose, ...groups.values()]
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .sort((a, b) => Number(entryInStock(b)) - Number(entryInStock(a)));
}

async function showShop(ctx) {
  const entries = await getShopEntries();
  if (!entries.length) {
    await smartSend(ctx, '🛒 The shop is being restocked. Please check back soon!', backMenuKeyboard());
    return;
  }
  const intro = await getSetting('shop_intro');
  await smartSend(ctx, intro, shopKeyboard(entries));
}

async function showGroup(ctx, groupId) {
  const entries = await getShopEntries();
  const g = entries.find((e) => e.isGroup && e.id === groupId);
  if (!g) return showShop(ctx);
  await smartSend(ctx, `${emojiHtml(g.emoji)} <b>${escapeHtml(g.name)}</b>\n\nChoose an option:`, shopKeyboard(g.items, { inGroup: true }));
}


// Step 1 of checkout: quantity selection (or straight to payment if only 1).
async function showQuantity(ctx, productId) {
  clearQtyPrompt(ctx.from.id);
  const product = await getProductWithStock(productId);
  if (!product || !product.isActive) {
    await ctx.answerCallbackQuery({ text: 'Product unavailable.', show_alert: true }).catch(() => {});
    return showShop(ctx);
  }

  const maxQty = product.usesStock ? Math.max(0, product.available) : 99;
  const inStock = !product.usesStock || product.available > 0;

  if (!inStock) {
    await smartSend(
      ctx,
      `${emojiHtml(product.emoji)} <b>${escapeHtml(product.name)}</b>\n\n😔 This item is currently out of stock. Please check back soon!`,
      backMenuKeyboard().text('⬅️ Back to Shop', 'shop')
    );
    return;
  }

  // Nothing to choose with a single unit — skip straight to paying for it.
  if (maxQty === 1) return showPayment(ctx, productId, 1);

  const stockLine = product.usesStock
    ? `📦 <b>In stock:</b> ${product.available}`
    : '♾️ <b>Always available</b>';
  const descBlock = product.description ? `\n\n${escapeHtml(product.description)}` : '';
  const text =
    `${emojiHtml(product.emoji)} <b>${escapeHtml(product.name)}</b>\n` +
    `💵 <b>Price:</b> ${money(num(product.price))} each\n` +
    `${stockLine}${descBlock}\n\n` +
    `🧮 <b>How many do you want?</b>`;

  await smartSend(ctx, text, qtyKeyboard(product, maxQty));
}

// Step 2: quantity is fixed, now choose how to pay.
async function showPayment(ctx, productId, qty) {
  clearQtyPrompt(ctx.from.id);
  const product = await getProductWithStock(productId);
  if (!product || !product.isActive) {
    await ctx.answerCallbackQuery({ text: 'Product unavailable.', show_alert: true }).catch(() => {});
    return showShop(ctx);
  }

  const maxQty = product.usesStock ? Math.max(0, product.available) : 99;
  if (maxQty < 1) {
    await smartSend(
      ctx,
      `${emojiHtml(product.emoji)} <b>${escapeHtml(product.name)}</b>\n\n😔 This item is currently out of stock. Please check back soon!`,
      backMenuKeyboard().text('⬅️ Back to Shop', 'shop')
    );
    return;
  }
  // Stock can fall between picking a quantity and landing here.
  qty = Math.min(Math.max(1, qty), maxQty);

  const total = num(product.price) * qty;
  // Carry the description through: this is the last screen before paying,
  // and where a customer checks what they are actually buying.
  const desc = product.description ? `\n${escapeHtml(product.description)}\n` : '';
  const text =
    `${emojiHtml(product.emoji)} <b>${escapeHtml(product.name)}</b>\n` +
    `━━━━━━━━━━━━━━━\n${desc}\n` +
    `🔢 <b>Quantity:</b> ${qty}\n` +
    `💵 <b>Price:</b> ${money(num(product.price))} each\n` +
    `🧮 <b>Total:</b> ${money(total)}\n\n` +
    `💳 <b>Choose your payment method:</b>`;

  await smartSend(ctx, text, paymentKeyboard(product, qty, maxQty, {
    balance: (await getWallet(ctx.dbUser.id)).balance, // this bot's wallet
    crypto: await cryptoEnabled(),
    nowpayments: await nowpaymentsEnabled(),
    eps: (await epsEnabled()) ? { rate: await getBdtRate() } : null,
  }));
}

// Ask for a quantity the presets don't cover.
async function askCustomQty(ctx, productId) {
  const product = await getProductWithStock(productId);
  if (!product || !product.isActive) {
    await ctx.answerCallbackQuery({ text: 'Product unavailable.', show_alert: true }).catch(() => {});
    return showShop(ctx);
  }
  const maxQty = product.usesStock ? Math.max(0, product.available) : 99;
  qtyPrompt.set(String(ctx.from.id), productId);
  await ctx.answerCallbackQuery().catch(() => {});
  await smartSend(
    ctx,
    `✏️ <b>How many do you want?</b>\n\n` +
      `${emojiHtml(product.emoji)} ${escapeHtml(product.name)} — ${money(num(product.price))} each\n\n` +
      `Send a number between <b>1</b> and <b>${maxQty}</b> as a message (e.g. <code>12</code>).`,
    qtyPromptKeyboard(productId)
  );
}

// Handle a text message while a custom quantity is awaited. Returns true if consumed.
async function handleQtyText(ctx) {
  const productId = qtyPrompt.get(String(ctx.from.id));
  if (!productId) return false;
  // A slash command is never a quantity — drop the prompt so the command runs
  // and nobody can get stuck here.
  if (String(ctx.message.text || '').startsWith('/')) { clearQtyPrompt(ctx.from.id); return false; }

  const product = await getProductWithStock(productId);
  if (!product || !product.isActive) {
    clearQtyPrompt(ctx.from.id);
    await ctx.reply('Product is no longer available.', { reply_markup: backMenuKeyboard().text('🛍️ Shop', 'shop') });
    return true;
  }

  const maxQty = product.usesStock ? Math.max(0, product.available) : 99;
  const qty = parseInt(String(ctx.message.text).replace(/[^\d]/g, ''), 10);
  if (!(qty > 0)) {
    await ctx.reply('❌ Please send a whole number, e.g. 12', { reply_markup: qtyPromptKeyboard(productId) });
    return true;
  }
  if (qty > maxQty) {
    await ctx.reply(
      `❌ Only <b>${maxQty}</b> available right now. Please send a smaller number.`,
      { parse_mode: 'HTML', reply_markup: qtyPromptKeyboard(productId) }
    );
    return true;
  }

  // showPayment clears the prompt itself.
  await showPayment(ctx, productId, qty);
  return true;
}

async function doPayWithBalance(ctx, productId, qty) {
  const product = await getProductWithStock(productId);
  if (!product || !product.isActive) {
    return ctx.answerCallbackQuery({ text: 'Product unavailable.', show_alert: true }).catch(() => {});
  }
  // Acknowledge instantly so the button stops spinning.
  await ctx.answerCallbackQuery({ text: '⚡ Processing your order…' }).catch(() => {});
  // Show a "working" message right away — delivery replaces it momentarily.
  const processing = await ctx.reply(
    '⚡ <b>Processing your balance payment…</b>\n\nYour items will arrive here in a second!',
    { parse_mode: 'HTML' }
  ).catch(() => null);

  try {
    await payWithBalance({ user: ctx.dbUser, product, quantity: qty });
    // sendDelivery already pushed the goods (or, for a supplier order still
    // processing, the "preparing your order" notice). Delete the interim
    // bubble so the chat stays clean.
    if (processing) await ctx.api.deleteMessage(ctx.chat.id, processing.message_id).catch(() => {});
  } catch (e) {
    if (processing) await ctx.api.deleteMessage(ctx.chat.id, processing.message_id).catch(() => {});
    if (e.code === 'INSUFFICIENT_BALANCE') {
      return smartSend(ctx, `😔 Not enough balance. Top up your wallet and try again.`, backMenuKeyboard().text('💳 Top Up', 'w:topup'));
    }
    if (e.code === 'OUT_OF_STOCK') {
      return smartSend(ctx, `😔 Sorry, that just went out of stock. Your balance was not charged.`, backMenuKeyboard().text('⬅️ Shop', 'shop'));
    }
    if (e.code === 'DELIVERY_ERROR') {
      return smartSend(ctx, `⚠️ Something went wrong during delivery. Your balance has been <b>fully refunded</b>. Please try again or contact support.`, backMenuKeyboard().text('💬 Support', 'support'), { parse_mode: 'HTML' });
    }
    logger.error({ err: e.message }, 'pay with balance failed');
    return smartSend(ctx, '⚠️ Something went wrong. Your balance was not charged. Please try again.', backMenuKeyboard());
  }
}


// USDT / LTC: the customer picks a network before any order is made.
async function showNetworks(ctx, productId, qty) {
  if (!(await nowpaymentsEnabled())) {
    return ctx.answerCallbackQuery({ text: 'This payment method is turned off right now. Please choose another payment method.', show_alert: true }).catch(() => {});
  }
  const product = await getProductWithStock(productId);
  if (!product || !product.isActive) {
    return ctx.answerCallbackQuery({ text: 'Product unavailable.', show_alert: true }).catch(() => {});
  }
  await ctx.answerCallbackQuery().catch(() => {});
  const title = `${emojiHtml(product.emoji)} ${escapeHtml(product.name)} ×${qty}`;
  return smartSend(ctx, networkText(title, money(num(product.price) * qty)), networkKeyboard((n) => `npgo:${productId}:${qty}:${n}`, `q:${productId}:${qty}`));
}

// Same order, another network. Without `network` it shows the choices.
async function doChangeNetwork(ctx, orderId, network) {
  const say = (text) => ctx.answerCallbackQuery({ text, show_alert: true }).catch(() => ctx.reply(text).catch(() => {}));
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { items: true } });
  if (!order || order.userId !== ctx.dbUser.id) return say('Order not found.');
  if (order.status !== 'PENDING' || !order.payAddress) return say('This order can no longer be changed. Please create a new one.');
  if (!(await nowpaymentsEnabled())) return say('This payment method is turned off right now.');
  if (!network) {
    await ctx.answerCallbackQuery().catch(() => {});
    return smartSend(ctx, networkText(orderTitle(order), money(num(order.amount), order.currency)), networkKeyboard((n) => `npset:${order.id}:${n}`, `order:${order.id}`));
  }
  try {
    const result = await changeNetwork(order, network);
    await ctx.answerCallbackQuery().catch(() => {});
    return smartSend(ctx, cryptoPayText(result.order, result.payMinutes), payKeyboard(result.order));
  } catch (e) {
    if (e.code === 'PAYMENT_SEEN') return say('We already see activity on your current payment. Please tap Check Payment Status instead.');
    if (e.code === 'TOO_MANY') return say('The network was changed too many times. Please cancel and create a new order.');
    if (e.code === 'AMOUNT_TOO_SMALL') return say(`This amount is too small for ${NETWORKS[network].label}. Please choose another network.`);
    logger.error({ err: e.message, order: order.publicId, network }, 'network change failed');
    return say('Could not change the network right now. Your current payment address still works.');
  }
}

async function doCheckout(ctx, productId, qty, provider = 'CRYPTOMUS', network = undefined) {
  // Old Crypto buttons stay in chats after the admin switches crypto off.
  const enabled = provider === 'NOWPAYMENTS' ? await nowpaymentsEnabled() : provider === 'EPS' ? await epsEnabled() : await cryptoEnabled();
  if (!enabled) {
    return ctx.answerCallbackQuery({ text: 'This payment method is turned off right now. Please choose another payment method.', show_alert: true }).catch(() => {});
  }
  const product = await getProductWithStock(productId);
  if (!product || !product.isActive) {
    return ctx.answerCallbackQuery({ text: 'Product unavailable.', show_alert: true }).catch(() => {});
  }

  await ctx.answerCallbackQuery({ text: 'Creating your invoice…' }).catch(() => {});

  let result;
  try {
    result = await createOrder({ user: ctx.dbUser, product, quantity: qty, provider, network });
  } catch (e) {
    if (e.code === 'OUT_OF_STOCK') {
      return smartSend(
        ctx,
        `😔 Sorry, only ${e.available} left in stock. Please pick a smaller quantity.`,
        backMenuKeyboard().text('⬅️ Back', `p:${productId}`)
      );
    }
    if (e.code === 'AMOUNT_TOO_SMALL') return smartSend(ctx, tooSmallText(network), backMenuKeyboard().text('⬅️ Back', `npchk:${productId}:${qty}`));
    logger.error({ err: e.message }, 'checkout failed');
    return smartSend(
      ctx,
      '⚠️ We couldn\'t create your payment right now. Please try again in a moment or contact support.',
      supportKeyboard()
    );
  }

  const { order } = result;
  if (provider === 'EPS') {
    const epsText =
      `🇧🇩 <b>Pay with bKash / Nagad / Card ⚡ (Auto)</b>\n` +
      `━━━━━━━━━━━━━━━\n\n` +
      `🧾 Order: <b>${escapeHtml(order.publicId)}</b>\n` +
      `${emojiHtml(product.emoji)} ${escapeHtml(product.name)} ×${qty}\n` +
      `💵 <b>Amount:</b> ${money(Number(order.payAmount), 'BDT')} <i>(${money(num(order.amount), order.currency)})</i>\n\n` +
      `💳 Tap <b>Pay Now</b> and pay with bKash, Nagad, Rocket, Upay, card or internet banking via EPS.\n\n` +
      `🤖 Your payment is verified <b>automatically</b> — after paying, just come back to this chat: your items arrive here within a minute. ✅\n\n` +
      `⏱️ This invoice expires in ${config.shop.orderExpiryMin} minutes.`;
    return smartSend(ctx, epsText, payKeyboard(order));
  }
  if (provider === 'NOWPAYMENTS') {
    return smartSend(ctx, cryptoPayText(order, result.payMinutes), payKeyboard(order));
  }
  const text =
    `💎 <b>Pay with Crypto ⚡ (Auto)</b>\n` +
    `━━━━━━━━━━━━━━━\n\n` +
    `🧾 Order: <b>${escapeHtml(order.publicId)}</b>\n` +
    `${emojiHtml(product.emoji)} ${escapeHtml(product.name)} ×${qty}\n` +
    `💵 <b>Amount:</b> ${money(num(order.amount), order.currency)}\n\n` +
    `💎 Tap <b>Pay Now</b> to pay with crypto (USDT, BTC, ETH, TRX & more).

` +
    `━━━━━━━━━━━━━━━
` +
    `⚡ <b>AUTOMATIC VERIFICATION</b>
` +
    `━━━━━━━━━━━━━━━

` +
    `🤖 Nothing else to do — we detect your payment <b>automatically</b> the moment it` +
    ` confirms on the blockchain, and your items arrive here in seconds. ✅

` +
    `⏱️ This invoice expires in ${config.shop.orderExpiryMin} minutes.`;

  await smartSend(ctx, text, payKeyboard(order));
}

async function doManualCheckout(ctx, method, productId, qty) {
  const m = config.manualMethod(method);
  if (!m) {
    return ctx.answerCallbackQuery({ text: 'Payment method unavailable.', show_alert: true }).catch(() => {});
  }
  const product = await getProductWithStock(productId);
  if (!product || !product.isActive) {
    return ctx.answerCallbackQuery({ text: 'Product unavailable.', show_alert: true }).catch(() => {});
  }

  await ctx.answerCallbackQuery({ text: 'Creating your order…' }).catch(() => {});

  let result;
  try {
    result = await createManualOrder({ user: ctx.dbUser, product, quantity: qty, method: m.key });
  } catch (e) {
    if (e.code === 'OUT_OF_STOCK') {
      return smartSend(
        ctx,
        `😔 Sorry, only ${e.available} left in stock. Please pick a smaller quantity.`,
        backMenuKeyboard().text('⬅️ Back', `p:${productId}`)
      );
    }
    logger.error({ err: e.message, method: m.key }, 'manual checkout failed');
    return smartSend(
      ctx,
      '⚠️ We couldn\'t create your order right now. Please try again.',
      supportKeyboard()
    );
  }

  const { order } = result;
  const auto = (m.key === 'BINANCE' && binanceApiReady()) || (m.key === 'BYBIT' && bybitApiReady());

  if (auto) {
    // Arm the transaction-id prompt now, so the customer can just paste it
    // after paying instead of pressing another button first.
    setTxPrompt(ctx.from.id, order.id);
  }

  const text =
    `${m.emoji} <b>Pay via ${escapeHtml(m.label)}${auto ? ' ⚡ (Auto)' : ''}</b>\n` +
    `━━━━━━━━━━━━━━━\n\n` +
    `🛍️ Item: <b>${escapeHtml(product.name)}</b>${qty > 1 ? ` ×${qty}` : ''}\n` +
    `💵 Send exactly: <b>${money(num(order.amount), order.currency)}</b>\n` +
    `🆔 ${escapeHtml(m.idLabel)}: <code>${escapeHtml(m.payId)}</code>\n` +
    `🧾 Order: <b>${escapeHtml(order.publicId)}</b>\n\n` +
    `⏰ This payment session expires in ${config.shop.orderExpiryMin} minutes.\n\n` +
    (auto
      ? `━━━━━━━━━━━━━━━\n` +
        `⚡ <b>AUTOMATIC VERIFICATION</b>\n` +
        `━━━━━━━━━━━━━━━\n\n` +
        `After paying, open the payment in your ${escapeHtml(m.label)} app, copy the ` +
        `<b>Transaction ID</b>, and <b>send it here as a message</b>.\n\n` +
        `🤖 We check it with ${escapeHtml(m.label)} instantly and deliver your items in ` +
        `seconds — no waiting for staff. ✅`
      : `After sending, tap <b>"I've Paid"</b> below. Our team verifies it and your ` +
        `items arrive here shortly. ⚡`);

  await smartSend(ctx, text, manualPayKeyboard(order, { autoVerify: auto, payId: m.payId, idLabel: m.idLabel }));
}

// tx-prompt state lives in tx_prompt.js to avoid a circular import with wallet.js
// (wallet.js also needs to arm the prompt, but it imports from handlers.js).
export { clearTxPrompt };

async function doManualPaid(ctx, orderId) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { user: true } });
  if (!order || order.userId !== ctx.dbUser.id) {
    return ctx.answerCallbackQuery({ text: 'Order not found.', show_alert: true }).catch(() => {});
  }
  if (order.status !== 'PENDING') {
    return ctx.answerCallbackQuery({ text: `Order is already ${order.status.toLowerCase()}.`, show_alert: true }).catch(() => {});
  }

  const m = config.manualMethod(order.method);
  const canAutoVerify =
    (order.method === 'BINANCE' && binanceApiReady()) ||
    (order.method === 'BYBIT' && bybitApiReady());

  // Auto-verify methods: ask customer to paste their Transaction ID.
  if (canAutoVerify) {
    setTxPrompt(ctx.from.id, order.id);
    await ctx.answerCallbackQuery().catch(() => {});
    const isBybit = order.method === 'BYBIT';
    return smartSend(
      ctx,
      `🧾 <b>Send your Transaction ID</b>\n\n` +
      `Order: <b>${escapeHtml(order.publicId)}</b> · ${money(num(order.amount), order.currency)}\n\n` +
      (isBybit
        ? `Open the payment in your <b>Bybit app</b>, go to the transfer details, and copy the <b>Transaction ID</b>, then send it here as a message.`
        : `Open the payment in your <b>Binance app</b> and copy the <b>Transaction ID</b> or <b>Order ID</b>, then send it here as a message.`) +
      `\n\n⚡ We'll verify it instantly and deliver your items.`,
      backMenuKeyboard().text('Cancel', `mcancel:${order.id}`).icon(UI.cross)
    );
  }

  // Everything else (Bybit) still goes to a human.
  await ctx.answerCallbackQuery({ text: 'Notifying admin…' }).catch(() => {});
  await notifyManualPending(order);
  await smartSend(
    ctx,
    `✅ <b>Payment submitted for verification!</b>

` +
    `🧾 Order: <b>${escapeHtml(order.publicId)}</b>
` +
    `💵 Amount: <b>${money(num(order.amount), order.currency)}</b>

` +
    `Our admin is checking your ${escapeHtml(m?.label || 'payment')} now. You'll receive your items here as soon as it's confirmed. ⚡

` +
    `Usually takes just a few minutes. 🕐`,
    backMenuKeyboard().text('🛍️ Shop', 'shop')
  );
}

function binanceApiReady() {
  return Boolean(config.binance.apiKey && config.binance.apiSecret && config.binance.payId);
}

function bybitApiReady() {
  return Boolean(config.bybit.apiKey && config.bybit.apiSecret && config.bybit.uid);
}

// Handle a transaction id sent while an order is awaiting one. Returns true if consumed.
async function handleTxReference(ctx) {
  const orderId = getTxPrompt(ctx.from.id);
  if (!orderId) return false;
  // A slash command is never a transaction id — drop the prompt and let the
  // command run, so a customer can never get stuck in this state.
  if (String(ctx.message.text || '').startsWith('/')) { clearTxPrompt(ctx.from.id); return false; }

  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || order.userId !== ctx.dbUser.id) { clearTxPrompt(ctx.from.id); return false; }
  if (order.status !== 'PENDING') {
    clearTxPrompt(ctx.from.id);
    await ctx.reply(`This order is already ${order.status.toLowerCase()}.`, { reply_markup: backMenuKeyboard() });
    return true;
  }

  const reference = String(ctx.message.text || '').trim();
  const methodLabel = order.method === 'BYBIT' ? 'Bybit' : 'Binance';
  const checking = await ctx.reply(`🔍 Checking your payment on ${methodLabel}…`).catch(() => null);

  let res;
  try {
    if (order.method === 'BYBIT') {
      res = await verifyBybitByReference(order, reference);
    } else {
      res = await verifyBinanceByReference(order, reference);
    }
  } catch (e) {
    logger.error({ err: e.message, order: order.publicId, method: order.method }, 'tx reference verification crashed');
    res = { ok: false, reason: 'api_error' };
  }
  if (checking) await ctx.api.deleteMessage(ctx.chat.id, checking.message_id).catch(() => {});

  if (res.ok) {
    clearTxPrompt(ctx.from.id);
    const amount = order.method === 'BYBIT'
      ? `${escapeHtml(String(res.tx.amount))} USDT`
      : `${escapeHtml(String(res.tx.amount))} ${escapeHtml(res.tx.currency)}`;
    await ctx.reply(
      `✅ <b>Payment confirmed!</b>\n\n` +
      `🧾 Order: <b>${escapeHtml(order.publicId)}</b>\n` +
      `💵 Received: <b>${amount}</b>\n\n` +
      `Your items have been delivered above. Thank you! 🎁`,
      { parse_mode: 'HTML', reply_markup: backMenuKeyboard().text('🛍️ Shop', 'shop') }
    );
    return true;
  }

  const owed = money(num(order.amount), order.currency);
  const appName = `${methodLabel} app`;
  const messages = {
    not_found:
      `❌ <b>We couldn't find that transaction.</b>\n\n` +
      `Please double-check the ID and send it again. Copy it directly from the payment details in your ${appName}.\n\n` +
      `If you paid only a moment ago, wait ~30 seconds and try once more.`,
    wrong_amount:
      `⚠️ <b>Amount doesn't match.</b>\n\n` +
      `That transfer was <b>${escapeHtml(String(res.tx?.amount ?? '?'))} USDT</b>, ` +
      `but this order is for <b>${owed}</b>.\n\n` +
      `Send the correct transaction ID, or contact support if you believe this is an error.`,
    already_used:
      `⚠️ <b>That transaction was already used</b> for another order.\n\n` +
      `Each payment can only be applied once. Please send the ID of the payment for <b>this</b> order.`,
    not_incoming:
      `⚠️ That transfer doesn't appear to be a completed incoming payment.\n\n` +
      `Please make sure the transfer is complete and send the correct Transaction ID.`,
    too_old:
      `⚠️ <b>That transfer is older than this order.</b>\n\n` +
      `Please send the ID of the payment you made for <b>${escapeHtml(order.publicId)}</b>.`,
    not_usdt:
      `⚠️ That transfer was not in USDT. Please send USDT and submit the correct Transaction ID.`,
    ref_too_short: `⚠️ That doesn't look like a transaction ID. Please copy the full ID from your ${appName}.`,
  };

  if (res.reason === 'api_error' || res.reason === 'not_configured') {
    // Our problem, not theirs — hand it to a human so nobody is left stranded.
    clearTxPrompt(ctx.from.id);
    await notifyManualPending(order);
    await ctx.reply(
      `⏳ <b>We couldn't reach ${methodLabel} right now.</b>\n\n` +
      `Don't worry — our team has been notified and will confirm your payment manually. You'll get your items here shortly. 🙏`,
      { parse_mode: 'HTML', reply_markup: supportKeyboard() }
    );
    return true;
  }

  await ctx.reply(messages[res.reason] || messages.not_found, {
    parse_mode: 'HTML',
    reply_markup: backMenuKeyboard().text('💬 Support', 'support'),
  });
  return true;
}

async function doCheckStatus(ctx, orderId) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || order.userId !== ctx.dbUser.id) {
    return ctx.answerCallbackQuery({ text: 'Order not found.', show_alert: true }).catch(() => {});
  }

  if (['DELIVERED'].includes(order.status)) {
    return ctx.answerCallbackQuery({ text: '✅ Already delivered! Check the messages above.', show_alert: true }).catch(() => {});
  }

  // A tap can be answered only once, so check first and answer with the
  // result. If the check took too long to answer the tap, send a message.
  const status = await reconcileOrder(order);
  const tell = (text) => ctx.answerCallbackQuery({ text, show_alert: true }).catch(() => ctx.reply(text).catch(() => {}));

  if (status === 'PAID') {
    // Delivery message is pushed by reconcile; just confirm here.
    await tell(order.kind === 'TOPUP' ? '✅ Payment confirmed! Your wallet is topped up.' : '✅ Payment confirmed! Your items are on the way.');
    return;
  }
  if (status === 'FAILED') {
    await ctx.answerCallbackQuery().catch(() => {});
    return smartSend(ctx, '⚠️ This payment failed or was cancelled. You can create a new order any time.', backMenuKeyboard());
  }
  await tell('⏳ Payment not received yet. If you just paid, give it a minute — it confirms automatically.');
}

async function doCancel(ctx, orderId) {
  clearTxPrompt(ctx.from.id);
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || order.userId !== ctx.dbUser.id) {
    return ctx.answerCallbackQuery({ text: 'Order not found.', show_alert: true }).catch(() => {});
  }
  if (order.status === 'PENDING') {
    await prisma.order.update({ where: { id: order.id }, data: { status: 'CANCELLED' } });
    await prisma.orderEvent.create({ data: { orderId: order.id, type: 'cancelled', message: 'Cancelled by user' } });
  }
  await ctx.answerCallbackQuery({ text: 'Order cancelled.' }).catch(() => {});
  await showShop(ctx);
}

// In one of the owner's own brand bots a customer only sees orders made there.
const orderScope = () => {
  const tenant = currentTenant();
  return tenant?.isOwnBrand ? { resellerBotId: tenant.id } : {};
};

async function showOrders(ctx) {
  const orders = await prisma.order.findMany({
    where: { userId: ctx.dbUser.id, ...orderScope() },
    orderBy: { createdAt: 'desc' },
    take: 10,
  });
  if (!orders.length) {
    return smartSend(ctx, '📦 You have no orders yet. Visit the shop to get started!', backMenuKeyboard().text('🛍️ Shop', 'shop'));
  }
  await smartSend(ctx, '📦 <b>Your recent orders</b>\n\nTap one to view details.', ordersKeyboard(orders));
}

async function showOrderDetail(ctx, orderId) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: { include: { stock: true } } },
  });
  if (!order || order.userId !== ctx.dbUser.id) {
    return ctx.answerCallbackQuery({ text: 'Order not found.', show_alert: true }).catch(() => {});
  }

  const lines = order.items
    .map((i) => `${emojiHtml(i.emoji)} ${escapeHtml(i.productName)} ×${i.quantity} — ${money(num(i.lineTotal), order.currency)}`)
    .join('\n');

  let deliveredBlock = '';
  if (order.status === 'DELIVERED') {
    const contents = order.items.flatMap((i) => i.stock.map((s) => `<code>${escapeHtml(s.content)}</code>`));
    if (contents.length) deliveredBlock = `\n\n🎁 <b>Your items:</b>\n${contents.join('\n')}`;
  }

  const text =
    `🧾 <b>Order ${escapeHtml(order.publicId)}</b>\n` +
    `${statusEmoji(order.status)} <b>Status:</b> ${order.status}\n` +
    `💵 <b>Total:</b> ${money(num(order.amount), order.currency)}\n` +
    `🗓️ ${dhakaTime(order.createdAt)}\n\n` +
    `${lines}${deliveredBlock}` +
    (order.status === 'PENDING' && order.payAddress ? `\n\n${cryptoInstructions(order)}` : '');

  await smartSend(ctx, text, orderDetailKeyboard(order));
}

async function showSupport(ctx) {
  const text = await getSetting('support_text');
  await smartSend(ctx, text, supportKeyboard());
}

async function showReferral(ctx) {
  // Program switched off by the admin: it does not exist for customers, so an
  // old button or /invite just lands on the main menu.
  // Not offered in resellers' bots.
  if (currentTenant() || !(await isReferralProgramEnabled())) return showMainMenu(ctx);
  if (ctx.dbUser.referralBlocked || (await isReferralBlocked(ctx.dbUser.id))) {
    return smartSend(
      ctx,
      `🚫 <b>Invite & Earn stopped</b>\n\nYour referral program access has been stopped by the admin. ` +
        `If you think this is a mistake, please contact support.`,
      new InlineKeyboard().text('🏠 Menu', 'menu')
    );
  }
  const link = referralLink(ctx.me.username, ctx.dbUser.id);
  const s = await referralStats(ctx.dbUser.id);
  const text =
    `🎁 <b>Invite & Earn</b>\n\n` +
    `Share your link. When a friend joins, you get <b>${money(RULES.joinBonus)}</b> instantly, ` +
    `and <b>${RULES.commissionPct}%</b> of their first <b>${RULES.maxCommissionOrders}</b> purchases.\n\n` +
    `🤝 <b>Invite a reseller</b> and earn <b>${money(RULES.resellerBonus)}</b> when they become one, ` +
    `plus <b>${RULES.resellerCommissionPct}%</b> of the profit on their purchases (up to ${money(RULES.resellerSpendCap)} total).\n\n` +
    `🔗 <b>Your link</b> (tap to copy):\n<code>${link}</code>\n\n` +
    `👥 Friends invited: <b>${s.invited}</b> (${s.buyers} bought)\n` +
    `📅 Today: <b>${s.today}/${RULES.dailyLimit}</b>\n` +
    `💰 Join bonuses: <b>${money(s.bonus)}</b>\n` +
    `💸 Commission: <b>${money(s.commission)}</b>\n` +
    `🏆 Total earned: <b>${money(s.total)}</b>\n\n` +
    `<i>Earnings go straight to your balance.</i>`;
  const share = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent('Get premium subscriptions at the best price 🎁')}`;
  const kb = new InlineKeyboard()
    .url('📤 Share Link', share)
    .row()
    .text('💳 My Balance', 'balance')
    .text('🏠 Menu', 'menu');
  await smartSend(ctx, text, kb);
}

async function showFaq(ctx) {
  const text = await getSetting('faq_text');
  await smartSend(ctx, text, backMenuKeyboard());
}

// ---------- registration ----------

export function registerHandlers(bot) {
  // Admin helper: send a message containing premium emoji and the bot replies
  // with their custom_emoji_id values (for src/emoji.js).
  // Also reads button icons (reply_markup) of forwarded bot messages.
  bot.on('message', async (ctx, next) => {
    if (!ctx.isAdmin) return next();
    const m = ctx.message;
    const text = m.text || m.caption || '';
    const lines = (m.entities || [])
      .concat(m.caption_entities || [])
      .filter((e) => e.type === 'custom_emoji')
      .map((e) => `${escapeHtml(text.substr(e.offset, e.length))} <code>${e.custom_emoji_id}</code>`);
    for (const row of m.reply_markup?.inline_keyboard || []) {
      for (const b of row) {
        if (b.icon_custom_emoji_id) lines.push(`button "${escapeHtml(b.text)}" icon <code>${b.icon_custom_emoji_id}</code>`);
      }
    }
    if (!lines.length) return next();
    await ctx.reply(lines.join('\n'), { parse_mode: 'HTML' });
  });

  // Deep links from channel posts: t.me/<bot>?start=p_42 opens product 42,
  // ?start=shop opens the shop. Plain /start shows the main menu as before.
  bot.command('start', async (ctx) => {
    const payload = String(ctx.match || '').trim();
    // Invite link: credit the referrer if this is a brand-new user, then carry on
    // to the normal welcome. Referral trouble never blocks the new customer.
    const referrerId = currentTenant() ? null : parseReferralPayload(payload);
    if (referrerId) {
      await registerReferral({ referrerId, referred: ctx.dbUser });
      return showMainMenu(ctx);
    }
    const m = /^p_(\d+)$/.exec(payload);
    if (m) return showQuantity(ctx, Number(m[1]));
    if (payload === 'shop') return showShop(ctx);
    return showMainMenu(ctx);
  });
  bot.command('menu', showMainMenu);
  bot.command('shop', showShop);
  bot.command('orders', showOrders);
  bot.command('help', showSupport);
  bot.command('invite', showReferral);
  bot.callbackQuery('ref', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await showReferral(ctx);
  });
  bot.command('whoami', (ctx) =>
    ctx.reply(
      `Your Telegram ID: <code>${ctx.from.id}</code>\nUsername: @${ctx.from.username || '—'}\nAdmin: ${ctx.isAdmin ? 'yes' : 'no'}`,
      { parse_mode: 'HTML' }
    )
  );

  bot.callbackQuery('noop', (ctx) => ctx.answerCallbackQuery().catch(() => {}));
  bot.callbackQuery('menu', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await showMainMenu(ctx);
  });
  bot.callbackQuery('shop', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await showShop(ctx);
  });
  bot.callbackQuery('orders', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await showOrders(ctx);
  });
  bot.callbackQuery('balance', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await showWallet(ctx);
  });
  bot.callbackQuery('support', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await showSupport(ctx);
  });
  bot.callbackQuery('faq', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await showFaq(ctx);
  });

  bot.callbackQuery(/^g:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await showGroup(ctx, Number(ctx.match[1]));
  });
  bot.callbackQuery(/^p:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await showQuantity(ctx, Number(ctx.match[1]));
  });
  // Quantity chosen -> payment step. Also catches the old in-place stepper
  // buttons still sitting in customers' older chat messages.
  bot.callbackQuery(/^q:(\d+):(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await showPayment(ctx, Number(ctx.match[1]), Number(ctx.match[2]));
  });
  bot.callbackQuery(/^pq:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await showQuantity(ctx, Number(ctx.match[1]));
  });
  bot.callbackQuery(/^qc:(\d+)$/, async (ctx) => {
    await askCustomQty(ctx, Number(ctx.match[1]));
  });
  bot.callbackQuery(/^checkout:(\d+):(\d+)$/, async (ctx) => {
    await doCheckout(ctx, Number(ctx.match[1]), Number(ctx.match[2]));
  });
  bot.callbackQuery(/^npchk:(\d+):(\d+)$/, async (ctx) => {
    await showNetworks(ctx, Number(ctx.match[1]), Number(ctx.match[2]));
  });
  bot.callbackQuery(/^npgo:(\d+):(\d+):(bep20|trc20|ltc)$/, async (ctx) => {
    await doCheckout(ctx, Number(ctx.match[1]), Number(ctx.match[2]), 'NOWPAYMENTS', ctx.match[3]);
  });
  bot.callbackQuery(/^npnet:(\d+)$/, async (ctx) => {
    await doChangeNetwork(ctx, Number(ctx.match[1]));
  });
  bot.callbackQuery(/^npset:(\d+):(bep20|trc20|ltc)$/, async (ctx) => {
    await doChangeNetwork(ctx, Number(ctx.match[1]), ctx.match[2]);
  });
  bot.callbackQuery(/^epschk:(\d+):(\d+)$/, async (ctx) => {
    await runEpsInBackground(ctx, () => doCheckout(ctx, Number(ctx.match[1]), Number(ctx.match[2]), 'EPS'));
  });
  bot.callbackQuery(/^paybal:(\d+):(\d+)$/, async (ctx) => {
    await doPayWithBalance(ctx, Number(ctx.match[1]), Number(ctx.match[2]));
  });
  bot.callbackQuery(/^check:(\d+)$/, async (ctx) => {
    await doCheckStatus(ctx, Number(ctx.match[1]));
  });
  bot.callbackQuery(/^cancel:(\d+)$/, async (ctx) => {
    await doCancel(ctx, Number(ctx.match[1]));
  });
  bot.callbackQuery(/^order:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await showOrderDetail(ctx, Number(ctx.match[1]));
  });

  // Manually-verified payments (Binance, Bybit, …)
  bot.callbackQuery(/^mchk:([A-Z]+):(\d+):(\d+)$/, async (ctx) => {
    await doManualCheckout(ctx, ctx.match[1], Number(ctx.match[2]), Number(ctx.match[3]));
  });
  bot.callbackQuery(/^mpaid:(\d+)$/, async (ctx) => {
    await doManualPaid(ctx, Number(ctx.match[1]));
  });
  bot.callbackQuery(/^mcancel:(\d+)$/, async (ctx) => {
    await doCancel(ctx, Number(ctx.match[1]));
  });

  // Legacy Binance-only callbacks. Messages already sitting in customers' chats
  // still carry these buttons, so they must keep working.
  bot.callbackQuery(/^binchk:(\d+):(\d+)$/, async (ctx) => {
    await doManualCheckout(ctx, 'BINANCE', Number(ctx.match[1]), Number(ctx.match[2]));
  });
  bot.callbackQuery(/^binpaid:(\d+)$/, async (ctx) => {
    await doManualPaid(ctx, Number(ctx.match[1]));
  });
  bot.callbackQuery(/^bincancel:(\d+)$/, async (ctx) => {
    await doCancel(ctx, Number(ctx.match[1]));
  });

  // Fallback for any stray text: transaction id, custom quantity, wallet
  // custom-amount entry, else show the menu.
  bot.on('message:text', async (ctx) => {
    if (await handleTxReference(ctx)) return;
    if (await handleQtyText(ctx)) return;
    if (ctx.message.text?.startsWith('/')) return; // unknown command
    if (await handleWalletText(ctx)) return;
    await showMainMenu(ctx);
  });
}
