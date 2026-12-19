// Admin: resellers' hosted bots — add by token, switch on/off, payouts.
import prisma from '../../db.js';
import { asyncRouter } from '../async_router.js';
import { requireAuth } from '../auth.js';
import { num } from '../../utils.js';
import logger from '../../logger.js';
import {
  addResellerBot, updateResellerToken, setResellerBotActive, deleteResellerBot,
  startResellerBot, isRunning, ResellerBotError,
} from '../../reseller/bots.js';
import { processWithdrawal, WithdrawError } from '../../reseller/earnings.js';

const router = asyncRouter((res, e) => fail(res, e));
router.use(requireAuth);

const r2 = (n) => Math.round(num(n) * 100) / 100;

function fail(res, e) {
  if (e instanceof ResellerBotError || e instanceof WithdrawError) {
    return res.status(e.code === 'not_found' ? 404 : 400).json({ error: e.message });
  }
  logger.error({ err: e.message }, 'reseller bots admin route failed');
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
}

function botOut(b, stats = {}) {
  return {
    id: b.id,
    username: b.username,
    ownerTelegramId: b.ownerTelegramId.toString(),
    ownerName: b.ownerName,
    isActive: b.isActive,
    status: b.status,
    running: isRunning(b.id),
    lastError: b.lastError,
    shopName: b.shopName,
    markupPct: num(b.markupPct),
    balance: r2(b.balance),
    totalEarned: r2(b.totalEarned),
    createdAt: b.createdAt,
    ...stats,
  };
}

router.get('/', async (req, res) => {
  const bots = await prisma.resellerBot.findMany({ orderBy: { id: 'asc' } });
  const ids = bots.map((b) => b.id);
  const [sales, customers, pending] = await Promise.all([
    prisma.order.groupBy({ by: ['resellerBotId'], where: { resellerBotId: { in: ids }, status: 'DELIVERED', kind: 'PURCHASE' }, _count: { _all: true }, _sum: { amount: true, resellerProfit: true } }),
    prisma.resellerCustomer.groupBy({ by: ['botId'], where: { botId: { in: ids } }, _count: { _all: true } }),
    prisma.resellerWithdrawal.findMany({ where: { status: 'PENDING' }, orderBy: { createdAt: 'asc' } }),
  ]);
  const saleMap = new Map(sales.map((s) => [s.resellerBotId, s]));
  const custMap = new Map(customers.map((c) => [c.botId, c._count._all]));
  const byId = new Map(bots.map((b) => [b.id, b]));
  res.json({
    bots: bots.map((b) => {
      const s = saleMap.get(b.id);
      return botOut(b, {
        orders: s?._count._all || 0,
        sales: r2(s?._sum.amount),
        profit: r2(s?._sum.resellerProfit),
        customers: custMap.get(b.id) || 0,
      });
    }),
    pendingWithdrawals: pending.map((w) => ({
      id: w.id, botId: w.botId, username: byId.get(w.botId)?.username || '?', ownerName: byId.get(w.botId)?.ownerName || '',
      amount: r2(w.amount), method: w.method, account: w.account, createdAt: w.createdAt,
    })),
  });
});

router.post('/', async (req, res) => {
  try {
    const b = req.body || {};
    res.json({ ok: true, ...(await addResellerBot({ token: b.token, ownerTelegramId: b.ownerTelegramId, ownerName: b.ownerName })) });
  } catch (e) { fail(res, e); }
});

router.get('/:id', async (req, res) => {
  const id = Number(req.params.id);
  const b = await prisma.resellerBot.findUnique({ where: { id } });
  if (!b) return res.status(404).json({ error: 'Not found' });
  const [orders, withdrawals] = await Promise.all([
    prisma.order.findMany({
      where: { resellerBotId: id }, orderBy: { createdAt: 'desc' }, take: 30,
      include: { user: { select: { username: true, firstName: true, telegramId: true } }, items: { select: { productName: true, quantity: true } } },
    }),
    prisma.resellerWithdrawal.findMany({ where: { botId: id }, orderBy: { createdAt: 'desc' }, take: 30 }),
  ]);
  res.json({
    bot: botOut(b),
    orders: orders.map((o) => ({
      id: o.id, publicId: o.publicId, status: o.status, kind: o.kind, amount: r2(o.amount), profit: r2(o.resellerProfit), createdAt: o.createdAt,
      items: o.items.map((i) => `${i.productName} ×${i.quantity}`).join(', '),
      customer: o.user.username ? '@' + o.user.username : (o.user.firstName || o.user.telegramId.toString()),
    })),
    withdrawals: withdrawals.map((w) => ({ id: w.id, amount: r2(w.amount), method: w.method, account: w.account, status: w.status, note: w.note, createdAt: w.createdAt, processedAt: w.processedAt })),
  });
});

router.post('/:id/active', async (req, res) => {
  try { res.json({ ok: true, ...(await setResellerBotActive(req.params.id, req.body?.active !== false)) }); }
  catch (e) { fail(res, e); }
});

router.post('/:id/restart', async (req, res) => {
  try { res.json({ ok: true, ...(await startResellerBot(req.params.id)) }); }
  catch (e) { fail(res, e); }
});

router.post('/:id/token', async (req, res) => {
  try { res.json({ ok: true, ...(await updateResellerToken(req.params.id, req.body?.token)) }); }
  catch (e) { fail(res, e); }
});

router.delete('/:id', async (req, res) => {
  try { await deleteResellerBot(req.params.id); res.json({ ok: true }); }
  catch (e) { fail(res, e); }
});

router.post('/withdrawals/:wid', async (req, res) => {
  try { res.json({ ok: true, withdrawal: await processWithdrawal(req.params.wid, { action: req.body?.action, note: req.body?.note }) }); }
  catch (e) { fail(res, e); }
});

export default router;
