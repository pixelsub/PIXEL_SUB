// Customer wallets. The main shop bot uses User.balance / User.totalSpent.
// Each reseller bot has its own wallet per customer (ResellerCustomer row), so
// money topped up in one bot is only seen and spent in that bot.
//
// botId = null → main shop wallet; a number → that reseller bot's wallet.
import prisma from '../db.js';
import { num } from '../utils.js';
import { currentTenant } from './context.js';

export const currentWalletBotId = () => currentTenant()?.id ?? null;

export async function getWallet(userId, botId = currentWalletBotId()) {
  if (botId == null) {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { balance: true, totalSpent: true } });
    return { balance: num(u?.balance), totalSpent: num(u?.totalSpent) };
  }
  const w = await prisma.resellerCustomer.findUnique({ where: { botId_userId: { botId, userId } }, select: { balance: true, totalSpent: true } });
  return { balance: num(w?.balance), totalSpent: num(w?.totalSpent) };
}

// Prisma operation (usable inside $transaction([...]) or with a tx client).
export function creditWalletOp(userId, botId, amount, db = prisma) {
  if (botId == null) return db.user.update({ where: { id: userId }, data: { balance: { increment: amount } } });
  return db.resellerCustomer.upsert({
    where: { botId_userId: { botId, userId } },
    update: { balance: { increment: amount } },
    create: { botId, userId, balance: amount },
  });
}

export const creditWallet = (userId, botId, amount) => creditWalletOp(userId, botId, amount);

// Take `amount` only if the balance still covers it. Returns true on success.
export async function debitWallet(userId, botId, amount) {
  const res = botId == null
    ? await prisma.user.updateMany({ where: { id: userId, balance: { gte: amount } }, data: { balance: { decrement: amount } } })
    : await prisma.resellerCustomer.updateMany({ where: { botId, userId, balance: { gte: amount } }, data: { balance: { decrement: amount } } });
  return res.count === 1;
}

// Lifetime spend shown in the reseller bot's wallet.
export function addSpentOp(userId, botId, amount, db = prisma) {
  return db.resellerCustomer.upsert({
    where: { botId_userId: { botId, userId } },
    update: { totalSpent: { increment: amount } },
    create: { botId, userId, totalSpent: amount },
  });
}
