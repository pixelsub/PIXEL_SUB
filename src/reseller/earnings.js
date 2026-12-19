// Reseller profit wallet: credit on delivery, withdrawals.
import prisma from '../db.js';
import logger from '../logger.js';
import { escapeHtml, money, num } from '../utils.js';

export const MIN_WITHDRAWAL = 5;
export const WITHDRAW_METHODS = ['bKash', 'Nagad', 'Binance USDT'];

const r2 = (n) => Math.round(num(n) * 100 + 1e-9) / 100;

// Credit a delivered reseller-bot order's profit to that reseller (once per
// order: ResellerEarning.orderId is unique, so a second delivery run is a no-op).
export async function creditResellerProfit(order) {
  const amount = r2(order.resellerProfit);
  if (!order.resellerBotId || !(amount > 0)) return { credited: false };
  try {
    await prisma.$transaction([
      prisma.resellerEarning.create({ data: { botId: order.resellerBotId, orderId: order.id, amount } }),
      prisma.resellerBot.update({
        where: { id: order.resellerBotId },
        data: { balance: { increment: amount }, totalEarned: { increment: amount } },
      }),
    ]);
  } catch (e) {
    if (e.code === 'P2002') return { credited: false, duplicate: true };
    if (e.code === 'P2025') return { credited: false, missingBot: true };
    throw e;
  }
  logger.info({ order: order.publicId, botId: order.resellerBotId, amount }, 'reseller profit credited');
  return { credited: true, amount };
}

export class WithdrawError extends Error {
  constructor(message) { super(message); this.code = 'bad_request'; }
}

// Reseller asks to cash out. The amount leaves their balance now (guarded so
// two requests can never overdraw) and returns if the admin rejects it.
export async function requestWithdrawal(botId, { amount, method, account }) {
  amount = r2(amount);
  method = String(method || '').trim();
  account = String(account || '').trim().slice(0, 120);
  if (!(amount >= MIN_WITHDRAWAL)) throw new WithdrawError(`Minimum withdrawal is ${money(MIN_WITHDRAWAL)}`);
  if (!WITHDRAW_METHODS.includes(method)) throw new WithdrawError('Choose bKash, Nagad or Binance USDT');
  if (account.length < 4) throw new WithdrawError('Enter the number / Binance ID to be paid to');
  const open = await prisma.resellerWithdrawal.count({ where: { botId, status: 'PENDING' } });
  if (open) throw new WithdrawError('You already have a withdrawal waiting. Please wait until it is processed.');

  const dec = await prisma.resellerBot.updateMany({
    where: { id: botId, balance: { gte: amount } },
    data: { balance: { decrement: amount } },
  });
  if (dec.count !== 1) throw new WithdrawError('Not enough balance');
  const w = await prisma.resellerWithdrawal.create({ data: { botId, amount, method, account } });

  const bot = await prisma.resellerBot.findUnique({ where: { id: botId }, select: { username: true, ownerName: true } });
  const { notifyAdmins } = await import('../bot/delivery.js');
  await notifyAdmins(
    `💸 <b>Reseller withdrawal request</b>\n\n` +
    `🤖 @${escapeHtml(bot?.username || '?')}${bot?.ownerName ? ` (${escapeHtml(bot.ownerName)})` : ''}\n` +
    `💰 <b>${money(amount)}</b> via ${escapeHtml(method)}\n` +
    `📱 <code>${escapeHtml(account)}</code>\n\n` +
    `Pay it, then mark it paid in Admin → Reseller Bots.`
  ).catch(() => {});
  return w;
}

// Admin marks a withdrawal paid or rejects it (rejecting returns the money).
export async function processWithdrawal(id, { action, note = '' }) {
  const w = await prisma.resellerWithdrawal.findUnique({ where: { id: Number(id) } });
  if (!w) throw new WithdrawError('Withdrawal not found');
  if (w.status !== 'PENDING') throw new WithdrawError(`Already ${w.status.toLowerCase()}`);
  const status = action === 'paid' ? 'PAID' : action === 'reject' ? 'REJECTED' : null;
  if (!status) throw new WithdrawError('Unknown action');

  // Claim the row first so a double click can never refund twice.
  const claimed = await prisma.resellerWithdrawal.updateMany({
    where: { id: w.id, status: 'PENDING' },
    data: { status, note: String(note || '').slice(0, 300), processedAt: new Date() },
  });
  if (claimed.count !== 1) throw new WithdrawError('Already processed');
  if (status === 'REJECTED') {
    await prisma.resellerBot.update({ where: { id: w.botId }, data: { balance: { increment: w.amount } } });
  }

  // Tell the reseller through their own bot.
  const { notifyResellerOwner } = await import('./bots.js');
  await notifyResellerOwner(
    w.botId,
    status === 'PAID'
      ? `✅ <b>Withdrawal paid</b>\n\n💰 ${money(num(w.amount))} was sent to your ${escapeHtml(w.method)} <code>${escapeHtml(w.account)}</code>.`
      : `❌ <b>Withdrawal rejected</b>\n\n💰 ${money(num(w.amount))} is back in your reseller balance.${note ? `\n📝 ${escapeHtml(note)}` : ''}`
  ).catch(() => {});
  return { ...w, status };
}
