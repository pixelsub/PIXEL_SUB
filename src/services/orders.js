import prisma from '../db.js';
import logger from '../logger.js';
import config from '../config.js';
import { shortId, invoiceOrderId, num } from '../utils.js';
import * as cryptomus from '../payments/cryptomus.js';
import * as nowpayments from '../payments/nowpayments.js';
import * as eps from '../payments/eps.js';
import * as binance from '../payments/binance.js';
import * as bybit from '../payments/bybit.js';
import { sendDelivery, sendOutOfStockApology, notifyAdmins, sendMessageSafe, sendToOrderUser } from '../bot/delivery.js';
import { applyTenantPricing, tenantOrderFields } from '../reseller/context.js';
import { creditResellerProfit } from '../reseller/earnings.js';
import { getWallet, creditWalletOp, debitWallet, addSpentOp, currentWalletBotId } from '../reseller/wallet.js';
import { render } from './settings.js';
import { money, escapeHtml } from '../utils.js';
import { InlineKeyboard } from 'grammy';
import { STOCK_COUNT, stockOf, isSupplierProduct } from './stock.js';
import { buyFromSupplier } from '../suppliers/index.js';
import { awardCommission } from './referrals.js';

// How many units of a product can be sold right now (own stock rows, or the
// supplier's live stock for supplier-backed products).
export async function availableStock(productId) {
  const p = await prisma.product.findUnique({ where: { id: productId }, include: STOCK_COUNT });
  return stockOf(p);
}

export async function logEvent(orderId, type, message = '') {
  try {
    await prisma.orderEvent.create({ data: { orderId, type, message } });
  } catch (e) {
    logger.warn({ err: e.message }, 'failed to write order event');
  }
}

// Hosted-invoice providers. Each hands back an invoice id + a pay URL (plus,
// for EPS, extra order fields to store).
export const INVOICE_PROVIDERS = new Set(['CRYPTOMUS', 'NOWPAYMENTS', 'EPS']);

// EPS failures are reported to admins (throttled): the reason is otherwise
// only visible in server logs.
let lastEpsAlert = 0;
async function alertEpsFailure(message) {
  if (Date.now() - lastEpsAlert < 10 * 60 * 1000) return;
  lastEpsAlert = Date.now();
  await notifyAdmins(
    `⚠️ <b>EPS payment could not be created</b>\n\n<code>${escapeHtml(String(message).slice(0, 700))}</code>\n\n` +
    `API: <code>${escapeHtml(config.eps.apiBase)}</code> (${config.eps.env})`
  ).catch(() => {});
}

async function createProviderInvoice(provider, args) {
  try {
    return await createProviderInvoiceInner(provider, args);
  } catch (e) {
    if (provider === 'EPS') await alertEpsFailure(e.message);
    throw e;
  }
}

async function createProviderInvoiceInner(provider, { amount, currency, orderId, description, user, network = 'bep20' }) {
  if (provider === 'EPS') {
    const rate = await eps.getBdtRate();
    const bdtAmount = eps.toBdt(amount, rate);
    const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ') || (user?.username ? `@${user.username}` : '');
    const inv = await eps.createPayment({ orderId, bdtAmount, productName: description, customer: { name } });
    const { merchantTransactionId } = inv;
    return {
      uuid: inv.transactionId || merchantTransactionId,
      url: inv.redirectUrl,
      // BDT figure frozen on the order: verification compares against it.
      extra: { paymentRef: merchantTransactionId, payCurrency: 'BDT', payAmount: String(bdtAmount) },
      note: `EPS ৳${bdtAmount} (rate ${rate}) · merchantTransactionId ${merchantTransactionId}`,
    };
  }
  if (provider === 'NOWPAYMENTS') {
    const p = await nowpayments.createPayment({ amount, currency, orderId, description, network });
    const net = nowpayments.NETWORKS[network];
    return {
      uuid: p.id,
      url: null, // paid from the chat, there is no page to open
      payMinutes: p.payMinutes,
      extra: { paymentRef: p.id, payAddress: p.address, payAmount: p.amount, payCurrency: net.pay, network: net.short },
      note: `${net.label} ${p.amount} · payment ${p.id} · ${p.address}`,
    };
  }
  const inv = await cryptomus.createInvoice({
    amount,
    currency,
    orderId,
    lifetimeSeconds: config.shop.orderExpiryMin * 60,
  });
  return { uuid: inv.uuid, url: inv.url };
}

/**
 * Create an order for a single product + quantity, and create a hosted crypto
 * invoice with `provider` (CRYPTOMUS or NOWPAYMENTS).
 * Returns { order, payUrl } or throws { code: 'OUT_OF_STOCK' | ... }.
 */
export async function createOrder({ user, product, quantity, provider = 'CRYPTOMUS', network }) {
  if (!INVOICE_PROVIDERS.has(provider)) throw new Error(`Unknown invoice provider ${provider}`);
  quantity = Math.max(1, Math.floor(Number(quantity) || 1));
  product = applyTenantPricing(product);

  if (product.usesStock) {
    const avail = await availableStock(product.id);
    if (avail < quantity) {
      const err = new Error('Not enough stock');
      err.code = 'OUT_OF_STOCK';
      err.available = avail;
      throw err;
    }
  }

  const unitPrice = num(product.price);
  const lineTotal = +(unitPrice * quantity).toFixed(2);
  const publicId = shortId('ORD');
  const invId = invoiceOrderId();
  const expiresAt = new Date(Date.now() + config.shop.orderExpiryMin * 60 * 1000);

  const order = await prisma.order.create({
    data: {
      publicId,
      userId: user.id,
      status: 'PENDING',
      method: provider,
      amount: lineTotal,
      currency: config.shop.currency,
      invoiceOrderId: invId,
      expiresAt,
      ...tenantOrderFields(product, quantity),
      items: {
        create: [
          {
            productId: product.id,
            productName: product.name,
            emoji: product.emoji,
            unitPrice,
            unitCost: num(product.cost),
            quantity,
            lineTotal,
          },
        ],
      },
    },
    include: { items: true, user: true },
  });

  await logEvent(order.id, 'created', `${quantity} × ${product.name}`);

  // Create the hosted crypto invoice.
  let invoice;
  try {
    invoice = await createProviderInvoice(provider, {
      amount: lineTotal,
      currency: order.currency,
      orderId: invId,
      description: `${publicId} - ${quantity} x ${product.name}`,
      user,
      network,
    });
  } catch (e) {
    logger.error({ err: e.message, order: publicId, provider }, 'invoice creation failed');
    await prisma.order.update({ where: { id: order.id }, data: { status: 'FAILED' } });
    await logEvent(order.id, 'note', `invoice creation failed: ${e.message}`);
    const err = new Error('Payment provider error');
    err.code = e.code === 'AMOUNT_TOO_SMALL' ? e.code : 'INVOICE_FAILED';
    throw err;
  }

  const updated = await prisma.order.update({
    where: { id: order.id },
    data: { invoiceUuid: invoice.uuid, payUrl: invoice.url, ...invoice.extra },
    include: { items: true, user: true },
  });
  await logEvent(order.id, 'invoice_created', invoice.note || `uuid=${invoice.uuid}`);

  return { order: updated, payUrl: invoice.url, payMinutes: invoice.payMinutes };
}

/**
 * Create a wallet TOP-UP order (buy store credit). Reuses the whole Cryptomus
 * invoice + webhook + poller pipeline; on payment we credit balance instead of
 * delivering a product.
 */
export async function createTopUpOrder({ user, amount, provider = 'CRYPTOMUS', network }) {
  if (!INVOICE_PROVIDERS.has(provider)) throw new Error(`Unknown invoice provider ${provider}`);
  amount = +Number(amount).toFixed(2);
  if (!(amount > 0)) {
    const err = new Error('Invalid amount');
    err.code = 'BAD_AMOUNT';
    throw err;
  }
  const publicId = shortId('TOP');
  const invId = invoiceOrderId();
  const expiresAt = new Date(Date.now() + config.shop.orderExpiryMin * 60 * 1000);

  const order = await prisma.order.create({
    data: {
      publicId,
      userId: user.id,
      status: 'PENDING',
      method: provider,
      kind: 'TOPUP',
      amount,
      currency: config.shop.currency,
      invoiceOrderId: invId,
      expiresAt,
      ...tenantOrderFields(null, 0),
    },
  });
  await logEvent(order.id, 'created', `wallet top-up ${money(amount)}`);

  let invoice;
  try {
    invoice = await createProviderInvoice(provider, {
      amount,
      currency: order.currency,
      orderId: invId,
      description: `${publicId} - wallet top-up`,
      user,
      network,
    });
  } catch (e) {
    logger.error({ err: e.message, order: publicId, provider }, 'top-up invoice failed');
    await prisma.order.update({ where: { id: order.id }, data: { status: 'FAILED' } });
    await logEvent(order.id, 'note', `invoice creation failed: ${e.message}`);
    const err = new Error('Payment provider error');
    err.code = e.code === 'AMOUNT_TOO_SMALL' ? e.code : 'INVOICE_FAILED';
    throw err;
  }

  const updated = await prisma.order.update({
    where: { id: order.id },
    data: { invoiceUuid: invoice.uuid, payUrl: invoice.url, ...invoice.extra },
  });
  await logEvent(order.id, 'invoice_created', invoice.note || `uuid=${invoice.uuid}`);
  return { order: updated, payUrl: invoice.url, payMinutes: invoice.payMinutes };
}

// Payments of an order whose customer changed network, before and after. Each
// address stays valid at NOWPayments, so each payment must stay recognisable.
const NETWORK_PAYMENT = 'network_payment';
const MAX_NETWORK_CHANGES = 4;
async function switchedPayments(orderId) {
  const rows = await prisma.orderEvent.findMany({ where: { orderId, type: NETWORK_PAYMENT }, orderBy: { id: 'asc' } });
  return [...new Set(rows.map((r) => r.message))];
}

/**
 * Give an unpaid NOWPayments order a new payment on another network. Refused
 * (code PAYMENT_SEEN) once money is on its way to the current address.
 */
export async function changeNetwork(order, network) {
  const fail = (code) => Object.assign(new Error(code), { code });
  if (order.status !== 'PENDING' || !order.payAddress || !nowpayments.NETWORKS[network]) throw fail('NOT_PAYABLE');
  const earlier = await switchedPayments(order.id);
  if (earlier.length > MAX_NETWORK_CHANGES) throw fail('TOO_MANY');
  const current = await nowpayments.getPayment(order.paymentRef);
  if (current.payment_status !== 'waiting') throw fail('PAYMENT_SEEN');

  const p = await createProviderInvoice('NOWPAYMENTS', {
    amount: num(order.amount),
    currency: order.currency,
    orderId: order.invoiceOrderId,
    description: `${order.publicId} - network change`,
    network,
  });
  for (const pid of [order.paymentRef, p.uuid]) {
    // Not logEvent, which swallows errors: a payment we fail to remember would
    // not be delivered. The new address is shown only once both are saved.
    if (!earlier.includes(pid)) await prisma.orderEvent.create({ data: { orderId: order.id, type: NETWORK_PAYMENT, message: pid } });
  }
  const updated = await prisma.order.update({
    where: { id: order.id },
    data: { invoiceUuid: p.uuid, ...p.extra, expiresAt: new Date(Date.now() + config.shop.orderExpiryMin * 60 * 1000) },
    include: { items: true, user: true },
  });
  await logEvent(order.id, 'invoice_created', p.note);
  return { order: updated, payMinutes: p.payMinutes };
}

/**
 * Create an order for Binance Pay (manual verification).
 * No external invoice is created — the customer pays to the admin's Binance ID
 * and then clicks "I've Paid" which notifies admins to verify.
 */
export async function createManualOrder({ user, product, quantity, method = 'BINANCE' }) {
  quantity = Math.max(1, Math.floor(Number(quantity) || 1));
  product = applyTenantPricing(product);
  const m = config.manualMethod(method);
  if (!m) {
    const err = new Error('Payment method unavailable');
    err.code = 'BAD_METHOD';
    throw err;
  }

  if (product.usesStock) {
    const avail = await availableStock(product.id);
    if (avail < quantity) {
      const err = new Error('Not enough stock');
      err.code = 'OUT_OF_STOCK';
      err.available = avail;
      throw err;
    }
  }

  const unitPrice = num(product.price);
  const lineTotal = +(unitPrice * quantity).toFixed(2);
  const publicId = shortId('ORD');
  const expiresAt = new Date(Date.now() + config.shop.orderExpiryMin * 60 * 1000);

  const order = await prisma.order.create({
    data: {
      publicId,
      userId: user.id,
      status: 'PENDING',
      method: m.key,
      amount: lineTotal,
      currency: config.shop.currency,
      expiresAt,
      ...tenantOrderFields(product, quantity),
      items: {
        create: [
          {
            productId: product.id,
            productName: product.name,
            emoji: product.emoji,
            unitPrice,
            unitCost: num(product.cost),
            quantity,
            lineTotal,
          },
        ],
      },
    },
    include: { items: true, user: true },
  });

  await logEvent(order.id, 'created', `${quantity} × ${product.name} (${m.label})`);
  return { order };
}

/**
 * Create a wallet top-up order via a manually-verified method.
 */
export async function createManualTopUpOrder({ user, amount, method = 'BINANCE' }) {
  amount = +Number(amount).toFixed(2);
  if (!(amount > 0)) {
    const err = new Error('Invalid amount');
    err.code = 'BAD_AMOUNT';
    throw err;
  }
  const m = config.manualMethod(method);
  if (!m) {
    const err = new Error('Payment method unavailable');
    err.code = 'BAD_METHOD';
    throw err;
  }
  const publicId = shortId('TOP');
  const expiresAt = new Date(Date.now() + config.shop.orderExpiryMin * 60 * 1000);

  const order = await prisma.order.create({
    data: {
      publicId,
      userId: user.id,
      status: 'PENDING',
      method: m.key,
      kind: 'TOPUP',
      amount,
      currency: config.shop.currency,
      expiresAt,
      ...tenantOrderFields(null, 0),
    },
  });
  await logEvent(order.id, 'created', `wallet top-up ${money(amount)} (${m.label})`);
  return { order };
}

// Older names kept so nothing that still imports them breaks.
export const createBinanceOrder = (args) => createManualOrder({ ...args, method: 'BINANCE' });
export const createBinanceTopUpOrder = (args) => createManualTopUpOrder({ ...args, method: 'BINANCE' });

/**
 * Notify admins that a customer claims to have paid via Binance.
 */
export async function notifyManualPending(order) {
  const user = await prisma.user.findUnique({ where: { id: order.userId } });
  if (!user) return;
  const m = config.manualMethod(order.method) || { label: order.method, emoji: '🔔', idLabel: 'ID', payId: '' };
  const name = user.username ? '@' + user.username : (user.firstName || 'User');
  const kindLabel = order.kind === 'TOPUP' ? 'Top-Up' : 'Purchase';
  const text =
    `${m.emoji} <b>${escapeHtml(m.label)} Payment Pending</b>\n\n` +
    `👤 ${escapeHtml(name)} (<code>${user.telegramId}</code>)\n` +
    `🧾 Order: <b>${escapeHtml(order.publicId)}</b>\n` +
    `💰 Amount: <b>${money(num(order.amount), order.currency)}</b>\n` +
    `📋 Type: ${kindLabel}\n\n` +
    `Customer says they paid to ${escapeHtml(m.idLabel)} <code>${escapeHtml(m.payId)}</code>.\n` +
    `Please verify the payment in your ${escapeHtml(m.label)} app.`;
  const kb = new InlineKeyboard()
    .text('✅ Approve', `a:binok:${order.id}`)
    .text('❌ Decline', `a:binno:${order.id}`);
  for (const id of config.telegram.adminIds) {
    await sendMessageSafe(id, text, { reply_markup: kb });
  }
}

/**
 * Settle a Binance order from the transaction reference the customer supplied.
 *
 * The reference identifies WHICH transfer they mean; it never authorises
 * delivery on its own. The transfer must independently prove itself: money in,
 * dated at/after the order, worth what is owed, and not already spent on
 * another order. Order.externalTxId is UNIQUE, so even a perfect race loses at
 * the database rather than delivering twice.
 *
 * Returns { ok: true, tx } or { ok: false, reason, tx? } — reasons are specific
 * so the customer can be told exactly what to fix.
 */
export async function verifyBinanceByReference(order, reference) {
  if (order.method !== 'BINANCE') return { ok: false, reason: 'not_binance' };
  if (order.status !== 'PENDING') return { ok: false, reason: 'not_pending' };
  if (!binance.isConfigured()) return { ok: false, reason: 'not_configured' };

  const claimed = await prisma.order.findMany({
    where: { externalTxId: { not: null } },
    select: { externalTxId: true },
  });

  const res = await binance.findPaymentByReference({
    reference,
    amount: num(order.amount),
    createdAt: order.createdAt,
    tolerancePct: config.binance.tolerancePct,
    usedTxIds: new Set(claimed.map((c) => c.externalTxId)),
  });

  if (res.error) {
    logger.info({ order: order.publicId, reason: res.error }, 'binance reference not accepted');
    return { ok: false, reason: res.error, tx: res.tx, owed: res.owed };
  }

  const tx = res.tx;
  // Claim first: the unique constraint is the real lock against double-spend.
  try {
    await prisma.order.update({
      where: { id: order.id },
      data: { externalTxId: String(tx.transactionId) },
    });
  } catch (e) {
    logger.warn({ err: e.message, order: order.publicId, tx: tx.transactionId }, 'binance tx already claimed');
    return { ok: false, reason: 'already_used' };
  }

  const payer = tx.payerInfo?.binanceId ? ` from ${tx.payerInfo.binanceId}` : '';
  await logEvent(
    order.id,
    'payment_received',
    `Binance Pay ${tx.amount} ${tx.currency}${payer} · tx ${tx.transactionId} (verified from customer reference)`
  );
  await markPaidAndDeliver(order.id, {
    payer_currency: tx.currency,
    payer_amount: String(tx.amount),
    network: 'Binance Pay',
  });
  logger.info({ order: order.publicId, tx: tx.transactionId }, 'binance payment verified by reference');
  return { ok: true, tx };
}

/**
 * Settle a Bybit order from the transaction ID the customer submitted.
 *
 * The customer sends USDT to our Bybit UID via Internal Transfer (off-chain,
 * user-to-user). They then paste the Transaction ID from their Bybit app.
 * This function looks it up via Bybit V5 API and, if everything checks out,
 * locks the tx under a DB unique constraint and triggers delivery.
 *
 * Returns { ok: true, tx } or { ok: false, reason, tx? }.
 */
export async function verifyBybitByReference(order, reference) {
  if (order.method !== 'BYBIT') return { ok: false, reason: 'not_bybit' };
  if (order.status !== 'PENDING') return { ok: false, reason: 'not_pending' };
  if (!bybit.isConfigured()) return { ok: false, reason: 'not_configured' };

  const claimed = await prisma.order.findMany({
    where: { externalTxId: { not: null } },
    select: { externalTxId: true },
  });

  const res = await bybit.findPaymentByReference({
    reference,
    amount: num(order.amount),
    createdAt: order.createdAt,
    tolerancePct: config.bybit.tolerancePct,
    usedTxIds: new Set(claimed.map((c) => c.externalTxId)),
  });

  if (res.error) {
    logger.info({ order: order.publicId, reason: res.error }, 'bybit reference not accepted');
    return { ok: false, reason: res.error, tx: res.tx, owed: res.owed };
  }

  const tx = res.tx;
  // Claim under unique constraint — the real double-spend guard.
  try {
    await prisma.order.update({
      where: { id: order.id },
      data: { externalTxId: String(tx.txID) },
    });
  } catch (e) {
    logger.warn({ err: e.message, order: order.publicId, tx: tx.txID }, 'bybit tx already claimed');
    return { ok: false, reason: 'already_used' };
  }

  const sender = tx.fromMemberId ? ` from UID ${tx.fromMemberId}` : '';
  await logEvent(
    order.id,
    'payment_received',
    `Bybit internal ${tx.amount} USDT${sender} · tx ${tx.txID} (verified from customer reference)`
  );
  await markPaidAndDeliver(order.id, {
    payer_currency: 'USDT',
    payer_amount: String(tx.amount),
    network: 'Bybit Internal',
  });
  logger.info({ order: order.publicId, tx: tx.txID }, 'bybit payment verified by reference');
  return { ok: true, tx };
}

/**
 * Try to settle a pending Binance order automatically by finding the matching
 * incoming Binance Pay transfer.
 *
 * Binance Pay carries no order reference, so a transfer is matched on amount +
 * time window. Two safeguards stop that being loose:
 *   1. transaction ids already attached to other orders are excluded, and
 *   2. Order.externalTxId is UNIQUE, so if two requests race for the same
 *      transfer the database rejects the second one.
 *
 * Returns { matched: true, tx } on success, or { matched: false, reason }.
 * Never throws to the caller — a Binance outage falls back to admin approval.
 */
export async function tryAutoVerifyBinance(order) {
  if (order.method !== 'BINANCE') return { matched: false, reason: 'not_binance' };
  if (order.status !== 'PENDING') return { matched: false, reason: 'not_pending' };
  if (!binance.isConfigured()) return { matched: false, reason: 'not_configured' };

  let tx;
  try {
    const claimed = await prisma.order.findMany({
      where: { externalTxId: { not: null } },
      select: { externalTxId: true },
    });
    tx = await binance.findIncomingPayment({
      amount: num(order.amount),
      createdAt: order.createdAt,
      tolerancePct: config.binance.tolerancePct,
      usedTxIds: new Set(claimed.map((c) => c.externalTxId)),
    });
  } catch (e) {
    logger.warn({ err: e.message, order: order.publicId }, 'binance auto-verify unavailable');
    return { matched: false, reason: 'api_error' };
  }

  if (!tx) return { matched: false, reason: 'no_match' };

  // Claim the transfer first. The unique constraint is the real lock: if another
  // order grabbed this transfer a moment ago, this write fails and we bail out
  // rather than delivering twice against one payment.
  try {
    await prisma.order.update({
      where: { id: order.id },
      data: { externalTxId: String(tx.transactionId) },
    });
  } catch (e) {
    logger.warn({ err: e.message, order: order.publicId, tx: tx.transactionId }, 'binance tx already claimed');
    return { matched: false, reason: 'tx_claimed' };
  }

  const payer = tx.payerInfo?.binanceId ? ` from ${tx.payerInfo.binanceId}` : '';
  await logEvent(
    order.id,
    'payment_received',
    `Binance Pay ${tx.amount} ${tx.currency}${payer} · tx ${tx.transactionId} (auto-verified)`
  );
  await markPaidAndDeliver(order.id, {
    payer_currency: tx.currency,
    payer_amount: String(tx.amount),
    network: 'Binance Pay',
  });
  logger.info({ order: order.publicId, tx: tx.transactionId }, 'binance payment auto-verified');
  return { matched: true, tx };
}

/**
 * A crypto payment arrived short of the invoice by more than the tolerance.
 * The money is already in the merchant account, so this must never be silent:
 * ping every admin with the real figures and one-tap approve/decline, and tell
 * the customer their payment is being looked at rather than that it failed.
 */
async function notifyUnderpaid(order, info, shortfall) {
  const user = await prisma.user.findUnique({ where: { id: order.userId } });
  const name = user?.username ? '@' + user.username : (user?.firstName || 'User');
  const gap = shortfall === null ? 'unknown' : shortfall.toFixed(2) + '%';

  const text =
    `⚠️ <b>Underpaid Crypto Payment</b>\n\n` +
    `👤 ${escapeHtml(name)}${user ? ` (<code>${user.telegramId}</code>)` : ''}\n` +
    `🧾 Order: <b>${escapeHtml(order.publicId)}</b>\n\n` +
    `💵 Invoiced: <b>${money(num(order.amount), order.currency)}</b>\n` +
    `📥 Received: <b>${escapeHtml(String(info.payment_amount ?? '?'))} ${escapeHtml(order.currency)}</b>` +
    `${info.payer_amount ? ` (${escapeHtml(String(info.payer_amount))} ${escapeHtml(info.payer_currency || '')})` : ''}\n` +
    `📉 Short by: <b>${gap}</b>\n` +
    `${info.merchant_amount ? `🏦 Credited to you: <b>${escapeHtml(String(info.merchant_amount))}</b>\n` : ''}` +
    `${info.txid ? `🔗 <code>${escapeHtml(String(info.txid).slice(0, 24))}…</code>\n` : ''}` +
    `\nThe funds <b>did arrive</b>. Approve to deliver, or decline and refund.`;

  const kb = new InlineKeyboard()
    .text('✅ Approve & deliver', `a:binok:${order.id}`)
    .text('❌ Decline', `a:binno:${order.id}`);

  for (const id of config.telegram.adminIds) {
    await sendMessageSafe(id, text, { reply_markup: kb });
  }

  await sendToOrderUser(
    { ...order, user },
    `⏳ <b>Payment received — being verified</b>\n\n` +
      `We got your payment for order <code>${escapeHtml(order.publicId)}</code>, but it came in slightly under the invoiced amount.\n\n` +
      `Our team is reviewing it now and you'll get your items here shortly. 🙏`
  );
}

/**
 * Admin approves a Binance payment → mark paid and deliver.
 */
export async function approveManualPayment(orderId) {
  return markPaidAndDeliver(orderId, { payer_currency: 'BINANCE' });
}

/**
 * Admin declines a Binance payment → mark order failed.
 */
export async function declineManualPayment(orderId) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { user: true } });
  if (!order) return;
  if (['DELIVERED', 'REFUNDED', 'CANCELLED'].includes(order.status)) return;
  await prisma.order.update({ where: { id: orderId }, data: { status: 'FAILED' } });
  await logEvent(orderId, 'note', 'Binance payment declined by admin');
  await sendToOrderUser(
    order,
    `❌ <b>Payment not verified</b>\n\nYour payment for order <code>${escapeHtml(order.publicId)}</code> (${money(num(order.amount), order.currency)}) could not be verified.\n\nIf you believe this is an error, please contact support.`
  );
}

// Credit a top-up to the user's wallet balance (idempotent per order).
async function creditTopUp(order) {
  // A top-up made in a reseller's bot goes to the wallet of that bot only.
  const botId = order.resellerBotId ?? null;
  await prisma.$transaction([
    prisma.order.update({ where: { id: order.id }, data: { status: 'DELIVERED', deliveredAt: new Date() } }),
    creditWalletOp(order.userId, botId, order.amount),
  ]);
  await logEvent(order.id, 'delivered', botId ? `wallet credited (reseller bot #${botId})` : 'wallet credited');
  const user = await prisma.user.findUnique({ where: { id: order.userId } });
  const wallet = await getWallet(order.userId, botId);
  await sendToOrderUser(
    { ...order, user },
    `✅ <b>Wallet topped up!</b>\n\n💰 Added <b>${money(num(order.amount), order.currency)}</b>\n💳 New balance: <b>${money(wallet.balance, order.currency)}</b>\n\nUse it at checkout with “Pay with Balance”. 🛍️`
  );
  logger.info({ order: order.publicId }, 'wallet top-up credited');
}

/**
 * Pay for a product immediately using the user's wallet balance.
 * Deducts balance, creates a PAID order, and delivers right away.
 */
// Unit price a reseller-API customer pays: the product price minus the
// per-product reseller discount the admin set (none by default).
export function resellerUnitPrice(product) {
  const pct = Math.min(100, Math.max(0, num(product.resellerDiscountPct)));
  return Math.max(0.01, Math.round(num(product.price) * (1 - pct / 100) * 100 + 1e-9) / 100);
}

export async function payWithBalance({ user, product, quantity, resellerRef = null, apiKeyId = null }) {
  quantity = Math.max(1, Math.floor(Number(quantity) || 1));
  // Inside a reseller's bot the customer pays that reseller's price.
  if (apiKeyId == null) product = applyTenantPricing(product);
  // API orders get the reseller discount; normal bot purchases pay the shop price.
  const unitPrice = apiKeyId != null ? resellerUnitPrice(product) : num(product.price);
  const total = +(unitPrice * quantity).toFixed(2);

  // Which wallet: the reseller bot's own wallet inside a reseller bot, else
  // the main shop wallet (API orders always use the main wallet).
  const walletBotId = apiKeyId == null ? currentWalletBotId() : null;
  const refund = () => creditWalletOp(user.id, walletBotId, total);

  // Re-read balance fresh to avoid stale reads.
  const fresh = await getWallet(user.id, walletBotId);
  if (fresh.balance < total) {
    const err = new Error('Insufficient balance');
    err.code = 'INSUFFICIENT_BALANCE';
    err.balance = fresh.balance;
    throw err;
  }
  if (product.usesStock) {
    const avail = await availableStock(product.id);
    if (avail < quantity) {
      const err = new Error('Not enough stock');
      err.code = 'OUT_OF_STOCK';
      err.available = avail;
      throw err;
    }
  }

  // Atomically deduct balance guarded against races (only if still sufficient).
  if (!(await debitWallet(user.id, walletBotId, total))) {
    const err = new Error('Insufficient balance');
    err.code = 'INSUFFICIENT_BALANCE';
    throw err;
  }

  let order;
  try {
    order = await prisma.order.create({
      data: {
        publicId: shortId('ORD'),
        userId: user.id,
        status: 'PAID',
        method: 'BALANCE',
        kind: 'PURCHASE',
        amount: total,
        currency: config.shop.currency,
        paidAt: new Date(),
        resellerRef,
        apiKeyId,
        ...(apiKeyId == null ? tenantOrderFields(product, quantity) : {}),
        items: {
          create: [{ productId: product.id, productName: product.name, emoji: product.emoji, unitPrice, unitCost: num(product.cost), quantity, lineTotal: total }],
        },
      },
    });
  } catch (e) {
    // Balance was already taken above — give it back before surfacing the error.
    await refund().catch(() => {});
    throw e;
  }
  await logEvent(order.id, 'payment_received', apiKeyId !== null ? `paid with wallet balance (reseller API${resellerRef !== null ? `, ref ${resellerRef}` : ''})` : 'paid with wallet balance');

  let result;
  try {
    result = await fulfillAndDeliver(order.id);
  } catch (e) {
    // Unexpected error during delivery (e.g. DB timeout on large orders).
    // Refund immediately so the customer is never left with money taken and no goods.
    logger.error({ err: e.message, order: order.publicId }, 'fulfillAndDeliver crashed — refunding balance');
    await refund().catch(() => {});
    await logEvent(order.id, 'note', `delivery error: ${e.message} — balance refunded`).catch(() => {});
    const err = new Error('Delivery failed');
    err.code = 'DELIVERY_ERROR';
    throw err;
  }

  if (!result.delivered && result.reason === 'out_of_stock') {
    // Refund balance since we couldn't fulfil. Marked REFUNDED so neither an
    // admin nor the supplier sweeper tries to fulfil it again afterwards.
    await prisma.$transaction([
      refund(),
      prisma.order.update({ where: { id: order.id }, data: { status: 'REFUNDED' } }),
    ]);
    await logEvent(order.id, 'note', 'balance refunded automatically (could not be fulfilled)');
    const err = new Error('Out of stock');
    err.code = 'OUT_OF_STOCK';
    throw err;
  }
  if (!result.delivered && result.reason === 'supplier_pending') {
    // Paid and being bought from the supplier; delivered by the sweeper.
    return { order, delivered: false, pending: true };
  }
  return { order, delivered: true };
}

/**
 * Buy the supplier-backed lines of an order from their suppliers and attach
 * the returned accounts to the order line as sold stock. Runs before (outside)
 * the DB transaction because it makes network calls.
 * Returns null when every supplier line is stocked, else { pending } or { failed }.
 */
async function procureSupplierLines(order) {
  for (const item of order.items) {
    if (!isSupplierProduct(item.product)) continue;
    const have = await prisma.stockItem.count({ where: { orderItemId: item.id } });
    if (have >= item.quantity) continue; // already bought (retry / redelivery)

    const key = `${order.publicId}-${item.id}`;
    const res = await buyFromSupplier(item.product, item.quantity - have, have ? `${key}-r${have}` : key);
    if (res.pending) {
      await logEvent(order.id, 'supplier_pending', res.message);
      return { pending: true };
    }
    if (!res.ok) {
      await logEvent(order.id, 'supplier_failed', `${res.code}: ${res.message}`);
      return { failed: true, message: `${item.productName}: ${res.code} — ${res.message}` };
    }
    const now = new Date();
    await prisma.stockItem.createMany({
      data: res.accounts.map((content) => ({ productId: item.productId, content, isSold: true, soldAt: now, orderItemId: item.id })),
    });
    // Record the real purchase cost so profit reports stay exact.
    if (res.unitCost != null) await prisma.orderItem.update({ where: { id: item.id }, data: { unitCost: res.unitCost } }).catch(() => {});
    await logEvent(order.id, 'note', `bought from supplier: order ${res.supplierOrderId || '?'}${res.test ? ' (TEST MODE — fake accounts)' : ''}`);
  }
  return null;
}

/**
 * Atomically claim stock and mark an order delivered. Safe against oversell
 * via guarded conditional updates (works under Postgres READ COMMITTED).
 */
export async function fulfillAndDeliver(orderId) {
  // Load order with items
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: { include: { product: true } }, user: true },
  });
  if (!order) return { delivered: false, reason: 'not_found' };
  if (['DELIVERED', 'REFUNDED', 'CANCELLED'].includes(order.status)) {
    return { delivered: false, reason: 'already_final' };
  }

  const deliveredItems = [];
  let outOfStock = false;
  let supplierFailure = null;

  if (order.items.some((i) => isSupplierProduct(i.product))) {
    const sup = await procureSupplierLines(order);
    if (sup?.pending) {
      const firstTime = (await prisma.orderEvent.count({ where: { orderId: order.id, type: 'supplier_pending' } })) === 1;
      if (firstTime) {
        await sendToOrderUser(
          order,
          `⏳ <b>Payment received — preparing your order</b>\n\nOrder <code>${escapeHtml(order.publicId)}</code> is being processed. Your items will arrive here automatically in a few minutes. 🙏`
        ).catch(() => {});
      }
      return { delivered: false, reason: 'supplier_pending' };
    }
    if (sup?.failed) {
      outOfStock = true;
      supplierFailure = sup.message;
    }
  }

  if (!outOfStock) await prisma.$transaction(async (tx) => {
    for (const item of order.items) {
      const rendered = { ...item, stock: [], deliveredContent: '' };

      // Supplier lines were bought above and their accounts are already
      // attached to this order line — just read them back.
      if (isSupplierProduct(item.product)) {
        const bought = await tx.stockItem.findMany({
          where: { orderItemId: item.id },
          orderBy: { id: 'asc' },
          take: item.quantity,
          select: { id: true, content: true },
        });
        if (bought.length < item.quantity) throw new Error('OUT_OF_STOCK_AT_DELIVERY');
        rendered.stock = bought;
        deliveredItems.push(rendered);
        continue;
      }

      // The product row can be gone (admin deleted it while this order was
      // still pending). Route to the manual-action path rather than crashing:
      // the buyer gets an apology and admins get pinged to fulfil or refund.
      if (!item.product) {
        logger.warn(
          { order: order.publicId, productName: item.productName },
          'delivery blocked: product was deleted after the order was placed'
        );
        throw new Error('OUT_OF_STOCK_AT_DELIVERY');
      }

      if (item.product.usesStock) {
        // Batch-claim stock items: findMany + updateMany = 2 queries per item type
        // instead of the old per-item loop (quantity × 2 queries). This prevents
        // Prisma interactive-transaction timeouts when ordering 10-50 items.
        const candidates = await tx.stockItem.findMany({
          where: { productId: item.productId, isSold: false, orderItemId: null },
          orderBy: { id: 'asc' },
          take: item.quantity,
          select: { id: true, content: true },
        });

        if (candidates.length < item.quantity) {
          throw new Error('OUT_OF_STOCK_AT_DELIVERY');
        }

        const ids = candidates.map((c) => c.id);
        const res = await tx.stockItem.updateMany({
          where: { id: { in: ids }, isSold: false },
          data: { isSold: true, soldAt: new Date(), orderItemId: item.id },
        });

        if (res.count < item.quantity) {
          // Race condition: another transaction claimed some items between our
          // findMany and updateMany. Roll back any partial claims.
          if (res.count > 0) {
            await tx.stockItem.updateMany({
              where: { id: { in: ids }, orderItemId: item.id },
              data: { isSold: false, soldAt: null, orderItemId: null },
            });
          }
          throw new Error('OUT_OF_STOCK_AT_DELIVERY');
        }

        rendered.stock = candidates;
      } else {
        rendered.deliveredContent = render(item.product.fixedContent || '', {
          order_id: order.publicId,
        });
      }
      deliveredItems.push(rendered);
    }

    await tx.order.update({
      where: { id: order.id },
      data: { status: 'DELIVERED', deliveredAt: new Date() },
    });
    await tx.user.update({
      where: { id: order.userId },
      data: { totalSpent: { increment: order.amount } },
    });
    // The reseller bot's wallet screen shows spend in that bot only.
    if (order.resellerBotId) await addSpentOp(order.userId, order.resellerBotId, order.amount, tx);
  }).catch((e) => {
    if (e.message === 'OUT_OF_STOCK_AT_DELIVERY') {
      outOfStock = true;
    } else {
      throw e;
    }
  });

  if (outOfStock) {
    await logEvent(order.id, 'note', supplierFailure ? `supplier could not fulfil — ${supplierFailure}` : 'stock depleted at delivery — needs manual action');
    await prisma.order.update({ where: { id: order.id }, data: { status: 'PAID' } }).catch(() => {});
    await sendOutOfStockApology({ ...order }).catch(() => {});
    // Balance payments are refunded automatically by payWithBalance.
    const action = order.method === 'BALANCE' ? "The customer's balance is refunded automatically." : 'Please fulfil or refund manually.';
    await notifyAdmins(
      supplierFailure
        ? `⚠️ <b>Order ${order.publicId}</b>: the supplier could not fulfil it.\n<code>${escapeHtml(supplierFailure)}</code>\n${action}`
        : `⚠️ <b>Order ${order.publicId}</b> was PAID but stock ran out at delivery. ${action}`
    ).catch(() => {});
    return { delivered: false, reason: 'out_of_stock' };
  }

  // Compose the delivery payload with claimed stock + user.
  const deliverPayload = {
    ...order,
    items: deliveredItems.map((di) => ({
      emoji: di.emoji,
      productName: di.productName,
      quantity: di.quantity,
      stock: di.stock,
      deliveredContent: di.deliveredContent,
    })),
  };

  await sendDelivery(deliverPayload).catch((e) =>
    logger.error({ err: e.message, order: order.publicId }, 'delivery message failed')
  );
  await logEvent(order.id, 'delivered', `${deliveredItems.length} item group(s)`);
  logger.info({ order: order.publicId }, 'order delivered');
  if (order.resellerBotId) {
    // Sold in a reseller's bot: the reseller earns their margin. No referral
    // commission on top, so one sale never pays out twice.
    await creditResellerProfit(order).catch((e) =>
      logger.error({ err: e.message, order: order.publicId }, 'reseller profit credit failed')
    );
  } else {
    // Referral commission for the buyer's inviter (no-op unless they were referred).
    await awardCommission(order.id);
  }
  return { delivered: true };
}

/**
 * Mark an order paid (idempotent) and trigger fulfilment/delivery.
 * Called by the webhook and the poller once Cryptomus confirms payment.
 */
export async function markPaidAndDeliver(orderId, paymentMeta = {}) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) return;
  if (['DELIVERED', 'REFUNDED', 'CANCELLED'].includes(order.status)) return;

  if (order.status === 'PENDING' || order.status === 'FAILED' || order.status === 'EXPIRED') {
    await prisma.order.update({
      where: { id: orderId },
      data: {
        status: 'PAID',
        paidAt: order.paidAt || new Date(),
        payCurrency: paymentMeta.payer_currency || paymentMeta.currency || order.payCurrency,
        // The column is text; NOWPayments sends numbers, which Prisma rejects.
        payAmount: String(paymentMeta.payer_amount || paymentMeta.amount || order.payAmount || '') || null,
        network: paymentMeta.network || order.network,
      },
    });
    await logEvent(orderId, 'payment_received', `via ${paymentMeta.payer_currency || 'crypto'}`);
  }

  // Wallet top-ups credit balance instead of delivering goods.
  const paid = await prisma.order.findUnique({ where: { id: orderId } });
  if (paid.kind === 'TOPUP') {
    if (paid.status !== 'DELIVERED') await creditTopUp(paid);
    return { delivered: true, topup: true };
  }

  return fulfillAndDeliver(orderId);
}

/**
 * Query the payment provider for the true status of an order and act on it.
 * `opts.paymentId` is the NOWPayments payment_id from a verified IPN (the
 * poller falls back to the one stored on the order).
 * Returns the resolved status string.
 */
export async function reconcileOrder(order, opts = {}) {
  // Manually-verified methods (Binance, Bybit, …) are confirmed by an admin,
  // never by an API call.
  if (config.manualMethodKeys.has(order.method)) return order.status;
  if (order.method === 'NOWPAYMENTS') {
    let status = await reconcileNowPayments(order, opts.paymentId, opts.signedIpn);
    if (opts.paymentId || !order.payAddress) return status;
    // The customer may have paid an address shown before a network change.
    for (const pid of await switchedPayments(order.id)) {
      if (!['PENDING', 'FAILED', 'EXPIRED'].includes(status)) break;
      if (pid === order.paymentRef) continue;
      const now = await prisma.order.findUnique({ where: { id: order.id } });
      if ((await reconcileNowPayments(now, pid)) === 'PAID') status = 'PAID';
    }
    return status;
  }
  if (order.method === 'EPS') return reconcileEps(order);
  if (!order.invoiceUuid && !order.invoiceOrderId) return order.status;
  let info;
  try {
    info = await cryptomus.getPaymentInfo({
      uuid: order.invoiceUuid || undefined,
      orderId: order.invoiceOrderId || undefined,
    });
  } catch (e) {
    logger.warn({ err: e.message, order: order.publicId }, 'reconcile: payment info fetch failed');
    return order.status;
  }

  const status = info.payment_status;
  logger.debug({ order: order.publicId, status }, 'reconcile status');

  if (cryptomus.PAID_STATUSES.has(status)) {
    await markPaidAndDeliver(order.id, info);
    return 'PAID';
  }
  if (cryptomus.UNDERPAID_STATUSES.has(status)) {
    return handleUnderpaid(order, info, cryptomus.shortfallPercent(info, num(order.amount)), config.cryptomus.underpayTolerancePct);
  }
  if (cryptomus.FAILED_STATUSES.has(status)) return failPending(order, status);
  return order.status; // still pending/processing
}

// Why a NOWPayments payment can't be used for this order, or null if it can.
// It must belong to THIS order and be for at least its full price. (Higher is
// fine: a "Payment markup" set in the NOWPayments dashboard raises it.)
function nowpaymentsMismatch(order, info) {
  const reasons = [];
  if (String(info?.order_id) !== String(order.invoiceOrderId)) reasons.push(`order_id ${info?.order_id} ≠ ${order.invoiceOrderId}`);
  if (!(Number(info?.price_amount) >= num(order.amount) - 0.01)) reasons.push(`price ${info?.price_amount} < ${num(order.amount)}`);
  if (String(info?.price_currency || '').toLowerCase() !== String(order.currency).toLowerCase()) reasons.push(`currency ${info?.price_currency} ≠ ${order.currency}`);
  return reasons.length ? reasons.join('; ') : null;
}

// Add a timeline note unless the latest event already says the same thing
// (the poller re-checks every tick).
async function noteOnce(orderId, message) {
  try {
    const last = await prisma.orderEvent.findFirst({ where: { orderId }, orderBy: { id: 'desc' } });
    if (last?.message === message) return;
  } catch { /* fall through and log it */ }
  await logEvent(orderId, 'note', message);
}

/**
 * opts.paymentId — payment_id to check (IPN / admin input; else the stored one)
 * opts.signedIpn  — the IPN body, ONLY when its HMAC signature verified. It is
 *   then trustworthy on its own and is used if the API lookup fails or returns
 *   something we can't match (the API stays first choice when it works).
 */
async function reconcileNowPayments(order, paymentId, signedIpn) {
  const pid = paymentId || order.paymentRef || (signedIpn?.payment_id ? String(signedIpn.payment_id) : null);
  // No payment yet: the customer hasn't picked a coin on the invoice page.
  // NOWPayments only tells us the payment_id through the IPN.
  if (!pid) return order.status;

  let info = null;
  let problem = null;
  try {
    const api = await nowpayments.getPayment(pid);
    const mismatch = nowpaymentsMismatch(order, api);
    if (mismatch) problem = `NOWPayments API payment ${pid} not accepted: ${mismatch}`;
    else info = api;
  } catch (e) {
    problem = `NOWPayments API lookup of payment ${pid} failed: ${e.message}`;
  }

  if (!info && signedIpn && String(signedIpn.payment_id) === String(pid) && !nowpaymentsMismatch(order, signedIpn)) {
    info = signedIpn;
    logger.warn({ order: order.publicId, pid, problem }, 'NOWPayments: using signed IPN (API lookup unusable)');
    await noteOnce(order.id, `${problem} — used the signed IPN instead`);
  }
  if (!info) {
    if (signedIpn) problem += `; signed IPN not usable either (${nowpaymentsMismatch(order, signedIpn) || 'different payment'})`;
    logger.warn({ order: order.publicId, pid, problem }, 'NOWPayments payment not accepted');
    await noteOnce(order.id, problem);
    return order.status;
  }

  // Money we must not deliver for by itself, but must not lose track of either:
  // a second transfer to the address of an order, or one for a cancelled order.
  // An address from before a network change is no extra while nothing is paid.
  const other = Boolean(order.payAddress) && order.paymentRef !== String(pid);
  const unpaid = ['PENDING', 'FAILED', 'EXPIRED'].includes(order.status);
  const switched = other && unpaid && (await switchedPayments(order.id)).includes(String(pid));
  const extra = other && !switched;
  if (extra || order.status === 'CANCELLED') {
    if (['finished', 'partially_paid'].includes(info.payment_status)) {
      const what = extra ? 'an extra transfer to an order that already had its own payment' : 'a payment for a cancelled order';
      await noteOnce(order.id, `NOWPayments payment ${pid}: ${what}`);
      await notifyAdmins(
        `⚠️ <b>Order ${order.publicId}</b>: received ${what}.\n` +
        `Got <b>${escapeHtml(String(info.actually_paid ?? '?'))} ${escapeHtml(String(info.pay_currency || ''))}</b>, payment <code>${escapeHtml(pid)}</code>.\nPlease check it and refund or credit the customer.`
      ).catch(() => {});
    }
    return order.status;
  }

  // A payment the customer moved away from says nothing about the order (it
  // will simply expire) unless money arrived on it.
  if (switched && !nowpayments.PAID_STATUSES.has(info.payment_status) && !nowpayments.UNDERPAID_STATUSES.has(info.payment_status)) return order.status;

  if (order.paymentRef !== String(pid)) {
    await prisma.order.update({ where: { id: order.id }, data: { paymentRef: String(pid) } });
    order = { ...order, paymentRef: String(pid) };
  }

  const status = info.payment_status;
  logger.debug({ order: order.publicId, status }, 'reconcile status (NOWPayments)');
  const meta = { payer_currency: info.pay_currency, payer_amount: info.actually_paid ?? info.pay_amount, network: info.network };

  if (nowpayments.PAID_STATUSES.has(status)) {
    await markPaidAndDeliver(order.id, meta);
    return 'PAID';
  }
  if (nowpayments.UNDERPAID_STATUSES.has(status)) {
    const shortfall = nowpayments.shortfallPercent(info);
    const view = {
      ...meta,
      payment_amount: shortfall === null ? undefined : +(num(order.amount) * (1 - shortfall / 100)).toFixed(2),
      txid: info.payin_hash,
    };
    return handleUnderpaid(order, view, shortfall, config.nowpayments.underpayTolerancePct);
  }
  if (nowpayments.FAILED_STATUSES.has(status)) return failPending(order, status);
  return order.status; // waiting / confirming
}

// EPS: read the transaction by our merchantTransactionId (stored in
// paymentRef). Delivery only on Status "Success" for THIS transaction and at
// least the BDT amount frozen on the order (payAmount). Failed/cancelled
// attempts are left PENDING — expiry cleans them up, and a customer who
// retries on the same EPS page can still succeed.
// The return page, the bot's "Check" button and the poller can all fire at
// once for the same order; only one may settle it.
const epsInFlight = new Set();

async function reconcileEps(order) {
  if (!order.paymentRef) return order.status;
  if (epsInFlight.has(order.id)) return order.status;
  epsInFlight.add(order.id);
  try {
    // Re-read: the caller's copy may be stale (e.g. delivered a moment ago).
    const fresh = await prisma.order.findUnique({ where: { id: order.id } });
    return await reconcileEpsLocked(fresh || order);
  } finally {
    epsInFlight.delete(order.id);
  }
}

async function reconcileEpsLocked(order) {
  const mtid = order.paymentRef;
  if (['DELIVERED', 'REFUNDED', 'CANCELLED', 'PAID'].includes(order.status)) return order.status;

  let info;
  try {
    info = await eps.getTransaction(mtid);
  } catch (e) {
    logger.warn({ err: e.message, order: order.publicId }, 'reconcile: EPS status fetch failed');
    return order.status;
  }

  const status = String(eps.field(info, 'Status') || '').trim().toLowerCase();
  logger.debug({ order: order.publicId, status }, 'reconcile status (EPS)');
  if (!eps.PAID_STATUSES.has(status)) return order.status;

  const paid = Number(String(eps.field(info, 'TotalAmount') ?? '').replace(/,/g, ''));
  const owed = Number(order.payAmount);
  const reasons = [];
  if (String(eps.field(info, 'MerchantTransactionId')) !== String(mtid)) reasons.push(`merchantTransactionId ${eps.field(info, 'MerchantTransactionId')} ≠ ${mtid}`);
  if (order.payCurrency === 'BDT' && Number.isFinite(owed) && !(paid >= owed - 0.5)) reasons.push(`paid ৳${paid} < ৳${owed}`);
  if (reasons.length) {
    const problem = `EPS payment ${mtid} not accepted: ${reasons.join('; ')}`;
    logger.warn({ order: order.publicId, problem }, 'EPS payment not accepted');
    await noteOnce(order.id, problem);
    return order.status;
  }

  const entity = eps.field(info, 'FinancialEntity');
  const epsTx = eps.field(info, 'EpsTransactionId');
  if (order.status === 'PENDING' || order.status === 'EXPIRED' || order.status === 'FAILED') {
    await logEvent(order.id, 'payment_received', `EPS ৳${paid}${entity ? ` via ${entity}` : ''}${epsTx ? ` · EPS tx ${epsTx}` : ''}`);
  }
  await markPaidAndDeliver(order.id, {
    payer_currency: 'BDT',
    payer_amount: String(paid),
    network: entity ? `EPS · ${entity}` : 'EPS',
  });
  return 'PAID';
}

async function failPending(order, status) {
  if (order.status === 'PENDING') {
    await prisma.order.update({ where: { id: order.id }, data: { status: 'FAILED' } });
    await logEvent(order.id, 'note', `payment ${status}`);
  }
  return 'FAILED';
}

// Funds arrived but landed under the invoice — typically a customer sending a
// round number of USDT, which the exchange rate turns into a few cents short.
// Deliver anyway when the gap is trivial; otherwise hand it to an admin. The
// one thing we never do is silently fail an order whose money we received.
async function handleUnderpaid(order, info, shortfall, tolerance) {
  {
    if (shortfall !== null && shortfall <= tolerance) {
      logger.info(
        { order: order.publicId, shortfallPct: shortfall.toFixed(3), tolerance },
        'underpaid within tolerance — delivering'
      );
      await logEvent(
        order.id,
        'note',
        `underpaid by ${shortfall.toFixed(2)}% (within ${tolerance}% tolerance) — auto-delivered`
      );
      await markPaidAndDeliver(order.id, info);
      return 'PAID';
    }

    // Alert admins once — the poller re-checks every tick while it stays PENDING.
    if (['PENDING', 'EXPIRED'].includes(order.status)) {
      const alreadyFlagged = await prisma.orderEvent.count({ where: { orderId: order.id, type: 'underpaid' } });
      if (!alreadyFlagged) {
        await logEvent(
          order.id,
          'underpaid',
          `underpaid by ${shortfall === null ? 'an unknown amount' : shortfall.toFixed(2) + '%'} — awaiting admin review`
        );
        await notifyUnderpaid(order, info, shortfall);
      }
    }
    return order.status; // stays PENDING so an admin can approve or refund
  }
}

// Mark long-unpaid pending orders as expired.
export async function expireStaleOrders() {
  const now = new Date();
  const stale = await prisma.order.findMany({
    where: { status: 'PENDING', expiresAt: { lt: now } },
    select: { id: true, publicId: true },
  });
  for (const o of stale) {
    await prisma.order.update({ where: { id: o.id }, data: { status: 'EXPIRED' } });
    await logEvent(o.id, 'expired', 'no payment before expiry');
  }
  if (stale.length) logger.info({ count: stale.length }, 'expired stale orders');
  return stale.length;
}

// Admin action: re-send delivery for an order (idempotent-ish; re-claims if needed).
export async function redeliverOrder(orderId) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: { include: { stock: true, product: true } }, user: true },
  });
  if (!order) throw new Error('Order not found');

  // If stock already claimed, just re-send it; otherwise run full fulfilment.
  // A deleted product counts as claimed: its codes live on the order item, so
  // re-sending works from stored stock alone.
  const alreadyClaimed = order.items.every(
    (i) => !i.product?.usesStock || i.stock.length >= i.quantity
  );
  if ((order.status === 'DELIVERED' || order.status === 'PAID') && alreadyClaimed) {
    const payload = {
      ...order,
      items: order.items.map((i) => ({
        emoji: i.emoji,
        productName: i.productName,
        quantity: i.quantity,
        stock: i.stock,
        deliveredContent: i.product && !i.product.usesStock
          ? render(i.product.fixedContent || '', { order_id: order.publicId })
          : '',
      })),
    };
    await sendDelivery(payload);
    await logEvent(order.id, 'note', 'admin re-sent delivery');
    return { redelivered: true };
  }
  return fulfillAndDeliver(orderId);
}

// Older names kept so nothing that still imports them breaks.
export const approveBinancePayment = approveManualPayment;
export const declineBinancePayment = declineManualPayment;
export const notifyBinancePending = notifyManualPending;
