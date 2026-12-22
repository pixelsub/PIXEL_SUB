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
import { billingConfig, subscriptionInfo, grantDays, BillingError, GRACE_DAYS } from '../../reseller/billing.js';
import { setSettings, getSetting } from '../../services/settings.js';
import { BOT_USERNAME_RE } from '../../bot/store.js';
import { listPendingApplications, processApplication, ApplicationError } from '../../reseller/applications.js';

const router = asyncRouter((res, e) => fail(res, e));
router.use(requireAuth);

const r2 = (n) => Math.round(num(n) * 100) / 100;
const DAY = 24 * 60 * 60 * 1000;

function fail(res, e) {
  if (e instanceof ResellerBotError || e instanceof WithdrawError || e instanceof BillingError || e instanceof ApplicationError) {
    return res.status(e.code === 'not_found' ? 404 : 400).json({ error: e.message });
  }
  logger.error({ err: e.message }, 'reseller bots admin route failed');
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
}

// paidUntil + status without extra queries ('free' vs 'active' needs the
// payment list, so the list shows 'active' for both; the detail view is exact).
function subOut(b, cfg) {
  const until = b.paidUntil ? new Date(b.paidUntil) : new Date(new Date(b.createdAt).getTime() + cfg.freeDays * DAY);
  const left = until.getTime() - Date.now();
  return {
    paidUntil: until,
    daysLeft: Math.ceil(left / DAY),
    subStatus: left >= 0 ? 'active' : left + GRACE_DAYS * DAY < 0 ? 'closed' : 'grace',
  };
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
  // The owner's own brands have their own page (routes/brands.js).
  const bots = await prisma.resellerBot.findMany({ where: { isOwnBrand: false }, orderBy: { id: 'asc' } });
  const ids = bots.map((b) => b.id);
  const [sales, customers, pending, billing, feeSum, applications] = await Promise.all([
    prisma.order.groupBy({ by: ['resellerBotId'], where: { resellerBotId: { in: ids }, status: 'DELIVERED', kind: 'PURCHASE' }, _count: { _all: true }, _sum: { amount: true, resellerProfit: true } }),
    prisma.resellerCustomer.groupBy({ by: ['botId'], where: { botId: { in: ids } }, _count: { _all: true } }),
    prisma.resellerWithdrawal.findMany({ where: { status: 'PENDING' }, orderBy: { createdAt: 'asc' } }),
    billingConfig(),
    prisma.resellerFeePayment.aggregate({ _sum: { amount: true } }),
    listPendingApplications(),
  ]);
  const saleMap = new Map(sales.map((s) => [s.resellerBotId, s]));
  const custMap = new Map(customers.map((c) => [c.botId, c._count._all]));
  const byId = new Map(bots.map((b) => [b.id, b]));
  res.json({
    applications,
    billing: { fee: billing.fee, freeDays: billing.freeDays, periodDays: billing.periodDays, graceDays: billing.graceDays, collected: r2(feeSum._sum.amount), demoBot: await getSetting('reseller_demo_bot') },
    bots: bots.map((b) => {
      const s = saleMap.get(b.id);
      return botOut(b, {
        orders: s?._count._all || 0,
        sales: r2(s?._sum.amount),
        profit: r2(s?._sum.resellerProfit),
        customers: custMap.get(b.id) || 0,
        ...subOut(b, billing),
      });
    }),
    pendingWithdrawals: pending.map((w) => ({
      id: w.id, botId: w.botId, username: byId.get(w.botId)?.username || '?', ownerName: byId.get(w.botId)?.ownerName || '',
      amount: r2(w.amount), method: w.method, account: w.account, createdAt: w.createdAt,
    })),
  });
});

// Monthly fee + free days for new bots (changing them never moves dates that
// are already set; it applies to new bots and to the next renewal).
router.post('/settings', async (req, res) => {
  const fee = Number(req.body?.fee);
  const freeDays = Number(req.body?.freeDays);
  if (!Number.isFinite(fee) || fee < 0 || fee > 1000) return res.status(400).json({ error: 'Monthly fee must be between 0 and 1000' });
  if (!Number.isInteger(freeDays) || freeDays < 0 || freeDays > 3660) return res.status(400).json({ error: 'Free days must be a whole number between 0 and 3660' });
  const data = { reseller_monthly_fee: Math.round(fee * 100) / 100, reseller_free_days: freeDays };
  if (req.body?.demoBot !== undefined) {
    const demo = String(req.body.demoBot || '').trim().replace(/^@/, '').replace(/^https?:\/\/t\.me\//i, '');
    if (demo && !BOT_USERNAME_RE.test(demo)) return res.status(400).json({ error: 'Demo bot: enter a bot username like Pixelsubdemo_bot (or leave it empty to hide the Test Bot button)' });
    data.reseller_demo_bot = demo;
  }
  await setSettings(data);
  res.json({ ok: true, billing: await billingConfig() });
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
  const [orders, withdrawals, subscription, fees] = await Promise.all([
    prisma.order.findMany({
      where: { resellerBotId: id }, orderBy: { createdAt: 'desc' }, take: 30,
      include: { user: { select: { username: true, firstName: true, telegramId: true } }, items: { select: { productName: true, quantity: true } } },
    }),
    prisma.resellerWithdrawal.findMany({ where: { botId: id }, orderBy: { createdAt: 'desc' }, take: 30 }),
    subscriptionInfo(b),
    prisma.resellerFeePayment.findMany({ where: { botId: id }, orderBy: { createdAt: 'desc' }, take: 24 }),
  ]);
  res.json({
    bot: botOut(b),
    subscription,
    fees: fees.map((f) => ({ amount: r2(f.amount), source: f.source, periodStart: f.periodStart, periodEnd: f.periodEnd, createdAt: f.createdAt })),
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

router.post('/:id/grant-days', async (req, res) => {
  try { res.json({ ok: true, ...(await grantDays(req.params.id, req.body?.days)) }); }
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

router.post('/applications/:aid', async (req, res) => {
  try { res.json({ ok: true, ...(await processApplication(req.params.aid, req.body?.action, { note: req.body?.note })) }); }
  catch (e) { fail(res, e); }
});

router.post('/withdrawals/:wid', async (req, res) => {
  try { res.json({ ok: true, withdrawal: await processWithdrawal(req.params.wid, { action: req.body?.action, note: req.body?.note }) }); }
  catch (e) { fail(res, e); }
});

export default router;
