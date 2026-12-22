// Monthly hosting fee for reseller bots.
//
// A new bot is free for `reseller_free_days` (default 60). After that it costs
// `reseller_monthly_fee` (default 4.5 USDT) per 30 days. The fee is taken
// automatically from the reseller's profit balance, or — if that is short —
// from their own customer wallet (which they can top up in their bot). If
// neither covers it, they get GRACE_DAYS; after that their bot tells
// customers the shop is closed until they pay (the owner can still /panel).
import prisma from '../db.js';
import logger from '../logger.js';
import { escapeHtml, money, num } from '../utils.js';
import { getSetting } from '../services/settings.js';
import { getWallet, creditWallet, debitWallet } from './wallet.js';

export const PERIOD_DAYS = 30;
export const GRACE_DAYS = 3;
const DAY = 24 * 60 * 60 * 1000;
const r2 = (n) => Math.round(num(n) * 100 + 1e-9) / 100;

export async function billingConfig() {
  const fee = Number(await getSetting('reseller_monthly_fee'));
  const freeDays = Number(await getSetting('reseller_free_days'));
  return {
    fee: Number.isFinite(fee) && fee >= 0 ? r2(fee) : 4.5,
    freeDays: Number.isFinite(freeDays) && freeDays >= 0 ? Math.floor(freeDays) : 60,
    periodDays: PERIOD_DAYS,
    graceDays: GRACE_DAYS,
  };
}

// Paid-until for a bot added now.
export async function initialPaidUntil(from = new Date()) {
  const { freeDays } = await billingConfig();
  return new Date(from.getTime() + freeDays * DAY);
}

// Effective paid-until (bots saved before billing existed count from createdAt).
export async function paidUntilOf(bot) {
  return bot.paidUntil ? new Date(bot.paidUntil) : initialPaidUntil(new Date(bot.createdAt));
}

// Can customers use this bot right now? (pure: works on a tenant object)
export function isClosedForNonPayment(bot, now = Date.now()) {
  if (!bot?.paidUntil || bot.isOwnBrand) return false;
  return new Date(bot.paidUntil).getTime() + GRACE_DAYS * DAY < now;
}

export async function subscriptionInfo(bot) {
  const cfg = await billingConfig();
  const until = await paidUntilOf(bot);
  const paidCount = await prisma.resellerFeePayment.count({ where: { botId: bot.id, source: { in: ['profit', 'wallet'] } } });
  const msLeft = until.getTime() - Date.now();
  let status = 'active';
  if (msLeft < 0) status = msLeft + GRACE_DAYS * DAY < 0 ? 'closed' : 'grace';
  else if (!paidCount) status = 'free';
  return {
    ...cfg,
    paidUntil: until,
    daysLeft: Math.ceil(msLeft / DAY),
    status, // free | active | grace | closed
    closesAt: new Date(until.getTime() + GRACE_DAYS * DAY),
  };
}

export class BillingError extends Error {
  constructor(message, code = 'bad_request') { super(message); this.code = code; }
}

// Take one month's fee and extend paidUntil by PERIOD_DAYS. Profit balance
// first, then the owner's wallet. Guarded so two runs at once (the hourly job
// and a "Pay now" click) can never charge twice for the same period.
export async function chargeMonth(botId) {
  const bot = await prisma.resellerBot.findUnique({ where: { id: Number(botId) } });
  if (!bot || bot.isOwnBrand) throw new BillingError('Reseller bot not found', 'not_found');
  const { fee } = await billingConfig();
  const oldUntil = await paidUntilOf(bot);
  const start = new Date(Math.max(oldUntil.getTime(), Date.now()));
  const end = new Date(start.getTime() + PERIOD_DAYS * DAY);

  // 1) profit balance
  let source = null;
  if (fee === 0) source = 'profit';
  else {
    const dec = await prisma.resellerBot.updateMany({ where: { id: bot.id, balance: { gte: fee } }, data: { balance: { decrement: fee } } });
    if (dec.count === 1) source = 'profit';
  }
  // 2) the owner's wallet in their own bot (what they top up there)
  let owner = null;
  let ownerWallet = 0;
  if (!source) {
    owner = await prisma.user.findUnique({ where: { telegramId: bot.ownerTelegramId } });
    if (owner) {
      if (await debitWallet(owner.id, bot.id, fee)) source = 'wallet';
      else ownerWallet = (await getWallet(owner.id, bot.id)).balance;
    }
  }
  if (!source) {
    throw new BillingError(`Not enough balance to pay ${money(fee)}. Your profit balance is ${money(num(bot.balance))}${owner ? ` and your wallet is ${money(ownerWallet)}` : ''}. Top up your wallet in your bot (Balance → Top Up), then pay again.`, 'insufficient');
  }

  // Extend — only if nobody else extended in the meantime.
  const moved = await prisma.resellerBot.updateMany({
    where: { id: bot.id, ...(bot.paidUntil ? { paidUntil: bot.paidUntil } : { paidUntil: null }) },
    data: { paidUntil: end },
  });
  if (moved.count !== 1) {
    // Lost the race: give the money back.
    if (source === 'profit' && fee > 0) await prisma.resellerBot.update({ where: { id: bot.id }, data: { balance: { increment: fee } } });
    if (source === 'wallet') await creditWallet(owner.id, bot.id, fee);
    throw new BillingError('This month was just paid. Refresh to see it.', 'race');
  }
  await prisma.resellerFeePayment.create({ data: { botId: bot.id, amount: fee, source, periodStart: start, periodEnd: end } });
  await refresh(bot.id);
  logger.info({ botId: bot.id, fee, source, until: end }, 'reseller monthly fee paid');
  return { fee, source, paidUntil: end };
}

// Admin gives free days (or fixes a date). Recorded as an "admin" payment of 0.
export async function grantDays(botId, days) {
  days = Math.floor(Number(days));
  if (!(days > 0 && days <= 3660)) throw new BillingError('Days must be between 1 and 3660');
  const bot = await prisma.resellerBot.findUnique({ where: { id: Number(botId) } });
  if (!bot || bot.isOwnBrand) throw new BillingError('Reseller bot not found', 'not_found');
  const start = new Date(Math.max((await paidUntilOf(bot)).getTime(), Date.now()));
  const end = new Date(start.getTime() + days * DAY);
  await prisma.resellerBot.update({ where: { id: bot.id }, data: { paidUntil: end } });
  await prisma.resellerFeePayment.create({ data: { botId: bot.id, amount: 0, source: 'admin', periodStart: start, periodEnd: end } });
  await refresh(bot.id);
  return { paidUntil: end };
}

async function refresh(botId) {
  const { refreshResellerBot } = await import('./bots.js');
  await refreshResellerBot(botId);
}

async function tellOwner(botId, text) {
  const { notifyResellerOwner } = await import('./bots.js');
  return notifyResellerOwner(botId, text).catch(() => false);
}

const fmtDate = (d) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short', year: 'numeric' }).format(d);

// Hourly: give old rows a paidUntil, remind 3 days before, auto-renew when
// due, warn during the grace period, and say when the shop closes. Each
// reminder goes out at most once per bot per day.
const reminded = new Map(); // `${botId}:${kind}` -> dhaka date
function once(botId, kind) {
  const today = fmtDate(new Date());
  const key = `${botId}:${kind}`;
  if (reminded.get(key) === today) return false;
  reminded.set(key, today);
  return true;
}

export async function billingTick() {
  const bots = await prisma.resellerBot.findMany({ where: { isActive: true, isOwnBrand: false } });
  const { fee } = await billingConfig();
  for (const bot of bots) {
    try {
      if (!bot.paidUntil) {
        await prisma.resellerBot.update({ where: { id: bot.id }, data: { paidUntil: await paidUntilOf(bot) } });
        await refresh(bot.id);
        continue;
      }
      const left = new Date(bot.paidUntil).getTime() - Date.now();
      if (left > 3 * DAY) continue;
      if (left > 0) {
        if (once(bot.id, 'soon')) {
          await tellOwner(bot.id,
            `🔔 <b>Your shop subscription renews on ${fmtDate(bot.paidUntil)}</b>\n\n` +
            `${money(fee)} will be taken from your profit balance (or your wallet). ` +
            `Keep at least ${money(fee)} there so your shop keeps running. Details: /panel`);
        }
        continue;
      }
      // Due: try to renew automatically.
      try {
        const r = await chargeMonth(bot.id);
        await tellOwner(bot.id, `✅ <b>Subscription renewed</b>\n\n${money(r.fee)} paid from your ${r.source === 'profit' ? 'profit balance' : 'wallet'}. Your shop is paid until <b>${fmtDate(r.paidUntil)}</b>.`);
      } catch (e) {
        if (!(e instanceof BillingError) || e.code === 'race') { if (!(e instanceof BillingError)) throw e; continue; }
        const closesAt = new Date(new Date(bot.paidUntil).getTime() + GRACE_DAYS * DAY);
        if (Date.now() < closesAt.getTime()) {
          if (once(bot.id, 'grace')) {
            await tellOwner(bot.id,
              `⚠️ <b>Subscription payment due — ${money(fee)}</b>\n\n${escapeHtml(e.message)}\n\n` +
              `Your shop closes for customers on <b>${fmtDate(closesAt)}</b> if it is not paid. Pay in /panel → Subscription.`);
          }
        } else if (once(bot.id, 'closed')) {
          await tellOwner(bot.id,
            `⛔ <b>Your shop is closed for customers</b>\n\nThe monthly fee of ${money(fee)} was not paid. ` +
            `Top up your wallet here (Balance → Top Up), then open /panel → Subscription → Pay now. Your shop opens again immediately.`);
          const { notifyAdmins } = await import('../bot/delivery.js');
          await notifyAdmins(`⛔ Reseller bot @${escapeHtml(bot.username)} is closed for customers: monthly fee not paid.`).catch(() => {});
        }
      }
    } catch (e) {
      logger.warn({ botId: bot.id, err: e.message }, 'reseller billing check failed');
    }
  }
}

let timer = null;
export function startBillingScheduler() {
  if (timer) return;
  const run = () => billingTick().catch((e) => logger.warn({ err: e.message }, 'reseller billing tick failed'));
  setTimeout(run, 60 * 1000);
  timer = setInterval(run, 60 * 60 * 1000);
}
export function stopBillingScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}
