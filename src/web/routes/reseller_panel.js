// Reseller panel API (/api/reseller). A reseller logs in with a one-time link
// from their own bot (/panel) and manages branding, contacts, prices and
// payouts for that one bot only.
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import prisma from '../../db.js';
import config from '../../config.js';
import logger from '../../logger.js';
import { num, startOfDay } from '../../utils.js';
import { STOCK_COUNT, stockOf } from '../../services/stock.js';
import { asyncRouter } from '../async_router.js';
import { consumePanelLoginToken, refreshResellerBot } from '../../reseller/bots.js';
import { running } from '../../reseller/registry.js';
import { resellerCost, resellerSellPrice, hiddenProductIds } from '../../reseller/context.js';
import { requestWithdrawal, WithdrawError, MIN_WITHDRAWAL, WITHDRAW_METHODS } from '../../reseller/earnings.js';
import { subscriptionInfo, chargeMonth, BillingError } from '../../reseller/billing.js';

const COOKIE = 'reseller_session';
const r2 = (n) => Math.round(num(n) * 100) / 100;

class PanelError extends Error {}

function onError(res, e) {
  if (e instanceof PanelError || e instanceof WithdrawError) return res.status(400).json({ error: e.message });
  logger.error({ err: e.message }, 'reseller panel route failed');
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
}

const router = asyncRouter(onError);

// ---------------------------------------------------------------- auth

const loginLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false });

router.post('/login', loginLimiter, async (req, res) => {
  const botId = consumePanelLoginToken(req.body?.token);
  if (!botId) return res.status(401).json({ error: 'This login link has expired or was already used. Send /panel to your bot for a new one.' });
  const token = jwt.sign({ rb: botId, role: 'reseller' }, config.admin.jwtSecret, { expiresIn: '7d' });
  res.cookie(COOKIE, token, { httpOnly: true, secure: config.isProd, sameSite: 'lax', maxAge: 7 * 24 * 60 * 60 * 1000 });
  res.json({ ok: true });
});

router.post('/logout', async (req, res) => {
  res.clearCookie(COOKIE);
  res.json({ ok: true });
});

router.use(async (req, res, next) => {
  try {
    const p = jwt.verify(req.cookies?.[COOKIE] || '', config.admin.jwtSecret);
    if (p.role !== 'reseller' || !p.rb) throw new Error('bad');
    const bot = await prisma.resellerBot.findUnique({ where: { id: Number(p.rb) } });
    if (!bot) throw new Error('gone');
    req.rbot = bot;
    next();
  } catch {
    res.status(401).json({ error: 'Please log in: send /panel to your bot.' });
  }
});

// ---------------------------------------------------------------- profile

function profile(b) {
  return {
    id: b.id,
    username: b.username,
    status: b.status,
    isActive: b.isActive,
    running: running.has(b.id),
    shopName: b.shopName,
    welcomeMessage: b.welcomeMessage,
    shopIntro: b.shopIntro,
    supportText: b.supportText,
    faqText: b.faqText,
    paidMessage: b.paidMessage,
    supportUsername: b.supportUsername,
    channelUrl: b.channelUrl,
    websiteUrl: b.websiteUrl,
    extraContact: b.extraContact,
    hasLogo: Boolean(b.logoMime),
    logoUrl: b.logoMime ? `/reseller-logo/${b.id}?v=${b.logoVersion}` : null,
    markupPct: num(b.markupPct),
    hiddenProducts: [...hiddenProductIds(b)],
    balance: r2(b.balance),
    totalEarned: r2(b.totalEarned),
  };
}

async function salesSince(botId, since) {
  const a = await prisma.order.aggregate({
    where: { resellerBotId: botId, status: 'DELIVERED', kind: 'PURCHASE', ...(since ? { deliveredAt: { gte: since } } : {}) },
    _count: { _all: true }, _sum: { amount: true, resellerProfit: true },
  });
  return { orders: a._count._all, sales: r2(a._sum.amount), profit: r2(a._sum.resellerProfit) };
}

router.get('/me', async (req, res) => {
  const b = req.rbot;
  const monthStart = new Date(startOfDay()); monthStart.setDate(1);
  const [today, month, all, customers, withdrawals, subscription, owner, fees] = await Promise.all([
    salesSince(b.id, startOfDay()),
    salesSince(b.id, monthStart),
    salesSince(b.id, null),
    prisma.resellerCustomer.count({ where: { botId: b.id } }),
    prisma.resellerWithdrawal.findMany({ where: { botId: b.id }, orderBy: { createdAt: 'desc' }, take: 20 }),
    subscriptionInfo(b),
    // The owner's wallet in their own bot.
    prisma.user.findUnique({ where: { telegramId: b.ownerTelegramId }, select: { id: true } })
      .then((u) => (u ? prisma.resellerCustomer.findUnique({ where: { botId_userId: { botId: b.id, userId: u.id } }, select: { balance: true } }) : null)),
    prisma.resellerFeePayment.findMany({ where: { botId: b.id }, orderBy: { createdAt: 'desc' }, take: 12 }),
  ]);
  res.json({
    bot: profile(b),
    stats: { today, month, all, customers },
    subscription: {
      ...subscription,
      walletBalance: r2(owner?.balance),
      payments: fees.map((f) => ({ amount: r2(f.amount), source: f.source, periodStart: f.periodStart, periodEnd: f.periodEnd, createdAt: f.createdAt })),
    },
    withdraw: { min: MIN_WITHDRAWAL, methods: WITHDRAW_METHODS },
    withdrawals: withdrawals.map((w) => ({ id: w.id, amount: r2(w.amount), method: w.method, account: w.account, status: w.status, note: w.note, createdAt: w.createdAt })),
  });
});

// ---------------------------------------------------------------- branding

const clean = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);

function cleanUrl(v, label) {
  const s = clean(v, 300);
  if (!s) return '';
  if (!/^https:\/\/[^\s<>"]+$/i.test(s)) throw new PanelError(`${label} must be a link starting with https://`);
  return s;
}

router.put('/branding', async (req, res) => {
  const b = req.body || {};
  // Only fields that were sent are changed.
  const has = (k) => b[k] !== undefined;
  const data = {};
  if (has('shopName')) {
    data.shopName = clean(b.shopName, 60);
    if (/[<>&]/.test(data.shopName)) throw new PanelError('Shop name cannot contain < > or &');
  }
  if (has('supportUsername')) {
    data.supportUsername = clean(b.supportUsername, 40).replace(/^@/, '').replace(/^https?:\/\/t\.me\//i, '');
    if (data.supportUsername && !/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(data.supportUsername)) throw new PanelError('Support username should look like @yourname');
  }
  const TEXT_MAX = { welcomeMessage: 1500, shopIntro: 800, supportText: 1500, faqText: 3000, paidMessage: 800, extraContact: 200 };
  for (const [k, max] of Object.entries(TEXT_MAX)) if (has(k)) data[k] = clean(b[k], max);
  if (has('channelUrl')) data.channelUrl = cleanUrl(b.channelUrl, 'Channel link');
  if (has('websiteUrl')) data.websiteUrl = cleanUrl(b.websiteUrl, 'Website link');
  const updated = await prisma.resellerBot.update({ where: { id: req.rbot.id }, data });
  await refreshResellerBot(updated.id);

  // Bot profile on Telegram (name / descriptions). Telegram rate-limits these,
  // so a failure is reported but never blocks saving the rest.
  const warnings = [];
  const api = running.get(updated.id)?.bot.api;
  if (api) {
    const tasks = [];
    if (b.botName !== undefined && clean(b.botName, 64)) tasks.push(['Bot name', () => api.setMyName(clean(b.botName, 64))]);
    if (b.botDescription !== undefined) tasks.push(['Bot description', () => api.setMyDescription(clean(b.botDescription, 512))]);
    if (b.botShortDescription !== undefined) tasks.push(['Short description', () => api.setMyShortDescription(clean(b.botShortDescription, 120))]);
    for (const [label, fn] of tasks) {
      try { await fn(); } catch (e) { warnings.push(`${label}: ${e.description || e.message}`); }
    }
  } else if (b.botName || b.botDescription || b.botShortDescription) {
    warnings.push('Your bot is not running right now, so its Telegram name/description could not be changed.');
  }
  res.json({ ok: true, bot: profile(updated), warnings });
});

// Current Telegram name / descriptions of the bot (to prefill the form).
router.get('/bot-profile', async (req, res) => {
  const api = running.get(req.rbot.id)?.bot.api;
  if (!api) return res.json({ available: false });
  const [name, description, shortDescription] = await Promise.all([
    api.getMyName().then((r) => r.name).catch(() => ''),
    api.getMyDescription().then((r) => r.description).catch(() => ''),
    api.getMyShortDescription().then((r) => r.short_description).catch(() => ''),
  ]);
  res.json({ available: true, name, description, shortDescription });
});

// Logo: a data URL (png / jpeg / webp, up to 500 KB).
const LOGO_TYPES = { 'image/png': true, 'image/jpeg': true, 'image/webp': true };
router.post('/logo', async (req, res) => {
  const m = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body?.dataUrl || ''));
  if (!m || !LOGO_TYPES[m[1]]) throw new PanelError('Upload a PNG, JPG or WEBP image');
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.length < 100) throw new PanelError('That image looks empty');
  if (bytes.length > 500 * 1024) throw new PanelError('Image is too large (max 500 KB)');
  const updated = await prisma.resellerBot.update({
    where: { id: req.rbot.id },
    data: { logoData: m[2], logoMime: m[1], logoVersion: { increment: 1 } },
  });
  await refreshResellerBot(updated.id);
  res.json({ ok: true, bot: profile(updated) });
});

router.delete('/logo', async (req, res) => {
  const updated = await prisma.resellerBot.update({ where: { id: req.rbot.id }, data: { logoData: null, logoMime: '', logoVersion: { increment: 1 } } });
  await refreshResellerBot(updated.id);
  res.json({ ok: true, bot: profile(updated) });
});

// ---------------------------------------------------------------- prices

router.get('/products', async (req, res) => {
  const b = req.rbot;
  const hidden = hiddenProductIds(b);
  const products = await prisma.product.findMany({
    where: { isActive: true },
    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    include: STOCK_COUNT,
  });
  res.json({
    markupPct: num(b.markupPct),
    products: products.map((p) => {
      const cost = resellerCost(p);
      const sell = resellerSellPrice(p, b);
      return {
        id: p.id, name: p.name, emoji: p.emoji,
        shopPrice: r2(p.price), yourCost: cost, yourPrice: sell, profit: r2(sell - cost),
        stock: p.usesStock ? stockOf(p) : null,
        hidden: hidden.has(p.id),
      };
    }),
  });
});

router.put('/pricing', async (req, res) => {
  const markup = Number(req.body?.markupPct);
  if (!Number.isFinite(markup) || markup < 0 || markup > 300) throw new PanelError('Markup must be between 0% and 300%');
  const hidden = Array.isArray(req.body?.hiddenProducts)
    ? [...new Set(req.body.hiddenProducts.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 1000)
    : [...hiddenProductIds(req.rbot)];
  const updated = await prisma.resellerBot.update({
    where: { id: req.rbot.id },
    data: { markupPct: Math.round(markup * 100) / 100, hiddenProducts: hidden.join(',') },
  });
  await refreshResellerBot(updated.id);
  res.json({ ok: true, bot: profile(updated) });
});

// ---------------------------------------------------------------- orders & customers

const pageOf = (q) => Math.max(1, Number(q.page) || 1);
const PAGE = 25;

router.get('/orders', async (req, res) => {
  const page = pageOf(req.query);
  const where = { resellerBotId: req.rbot.id, kind: 'PURCHASE', status: { in: ['PAID', 'DELIVERED', 'REFUNDED'] } };
  const [total, orders] = await Promise.all([
    prisma.order.count({ where }),
    prisma.order.findMany({
      where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * PAGE, take: PAGE,
      include: { user: { select: { username: true, firstName: true } }, items: { select: { productName: true, quantity: true } } },
    }),
  ]);
  res.json({
    page, pages: Math.max(1, Math.ceil(total / PAGE)), total,
    orders: orders.map((o) => ({
      publicId: o.publicId, status: o.status, amount: r2(o.amount), profit: o.status === 'DELIVERED' ? r2(o.resellerProfit) : 0, createdAt: o.createdAt,
      items: o.items.map((i) => `${i.productName} ×${i.quantity}`).join(', '),
      customer: o.user.username ? '@' + o.user.username : (o.user.firstName || 'Customer'),
    })),
  });
});

const customerName = (u) => [u?.firstName, u?.lastName].filter(Boolean).join(' ') || 'Customer';

// Customers of this bot only. ?q= searches name, @username or Telegram ID.
router.get('/customers', async (req, res) => {
  const page = pageOf(req.query);
  const q = String(req.query.q || '').trim().replace(/^@/, '').slice(0, 64);
  const where = { botId: req.rbot.id };
  if (q) {
    // Only among this bot's customers.
    const mine = (await prisma.resellerCustomer.findMany({ where: { botId: req.rbot.id }, select: { userId: true } })).map((r) => r.userId);
    const M = config.database.searchMode;
    const or = [
      { username: { contains: q, mode: M } },
      { firstName: { contains: q, mode: M } },
      { lastName: { contains: q, mode: M } },
    ];
    if (/^\d{4,15}$/.test(q)) or.push({ telegramId: BigInt(q) });
    const found = await prisma.user.findMany({ where: { id: { in: mine }, OR: or }, select: { id: true } });
    where.userId = { in: found.map((u) => u.id) };
  }
  const [total, rows] = await Promise.all([
    prisma.resellerCustomer.count({ where }),
    prisma.resellerCustomer.findMany({ where, orderBy: { lastSeenAt: 'desc' }, skip: (page - 1) * PAGE, take: PAGE }),
  ]);
  const ids = rows.map((r) => r.userId);
  const [users, spend, last] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, username: true, firstName: true, lastName: true, telegramId: true } }),
    prisma.order.groupBy({ by: ['userId'], where: { userId: { in: ids }, resellerBotId: req.rbot.id, status: 'DELIVERED', kind: 'PURCHASE' }, _count: { _all: true }, _sum: { amount: true, resellerProfit: true } }),
    prisma.order.groupBy({ by: ['userId'], where: { userId: { in: ids }, resellerBotId: req.rbot.id, kind: 'PURCHASE', status: { in: ['PAID', 'DELIVERED'] } }, _max: { createdAt: true } }),
  ]);
  const uMap = new Map(users.map((u) => [u.id, u]));
  const sMap = new Map(spend.map((s) => [s.userId, s]));
  const lMap = new Map(last.map((l) => [l.userId, l._max.createdAt]));
  res.json({
    page, pages: Math.max(1, Math.ceil(total / PAGE)), total,
    customers: rows.map((r) => {
      const u = uMap.get(r.userId) || {};
      const s = sMap.get(r.userId);
      return {
        id: r.userId,
        name: customerName(u),
        username: u.username || null,
        telegramId: u.telegramId ? u.telegramId.toString() : null,
        balance: r2(r.balance),
        orders: s?._count._all || 0,
        spent: r2(s?._sum.amount),
        profit: r2(s?._sum.resellerProfit),
        lastOrderAt: lMap.get(r.userId) || null,
        firstSeenAt: r.firstSeenAt,
        lastSeenAt: r.lastSeenAt,
      };
    }),
  });
});

// One customer: details, wallet in this bot, and their recent orders here.
router.get('/customers/:userId', async (req, res) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId)) throw new PanelError('Customer not found');
  const link = await prisma.resellerCustomer.findUnique({ where: { botId_userId: { botId: req.rbot.id, userId } } });
  if (!link) return res.status(404).json({ error: 'Customer not found' });
  const where = { userId, resellerBotId: req.rbot.id };
  const [u, stats, topups, orders] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { username: true, firstName: true, lastName: true, telegramId: true } }),
    prisma.order.aggregate({ where: { ...where, kind: 'PURCHASE', status: 'DELIVERED' }, _count: { _all: true }, _sum: { amount: true, resellerProfit: true } }),
    prisma.order.aggregate({ where: { ...where, kind: 'TOPUP', status: 'DELIVERED' }, _count: { _all: true }, _sum: { amount: true } }),
    prisma.order.findMany({
      where: { ...where, status: { in: ['PAID', 'DELIVERED', 'REFUNDED'] } }, orderBy: { createdAt: 'desc' }, take: 20,
      include: { items: { select: { productName: true, quantity: true } } },
    }),
  ]);
  res.json({
    customer: {
      id: userId,
      name: customerName(u),
      username: u?.username || null,
      telegramId: u?.telegramId ? u.telegramId.toString() : null,
      balance: r2(link.balance),
      spent: r2(stats._sum.amount),
      orders: stats._count._all,
      profit: r2(stats._sum.resellerProfit),
      topups: topups._count._all,
      toppedUp: r2(topups._sum.amount),
      firstSeenAt: link.firstSeenAt,
      lastSeenAt: link.lastSeenAt,
    },
    orders: orders.map((o) => ({
      publicId: o.publicId, kind: o.kind, status: o.status, method: o.method, amount: r2(o.amount),
      profit: o.kind === 'PURCHASE' && o.status === 'DELIVERED' ? r2(o.resellerProfit) : 0,
      items: o.kind === 'TOPUP' ? 'Wallet top-up' : o.items.map((i) => `${i.productName} ×${i.quantity}`).join(', '),
      createdAt: o.createdAt,
    })),
  });
});

// ---------------------------------------------------------------- subscription

// Pay the next month now (profit balance first, then the owner's wallet).
router.post('/subscription/pay', async (req, res) => {
  try {
    const r = await chargeMonth(req.rbot.id);
    res.json({ ok: true, ...r });
  } catch (e) {
    if (e instanceof BillingError) throw new PanelError(e.message);
    throw e;
  }
});

// ---------------------------------------------------------------- withdraw

router.post('/withdraw', async (req, res) => {
  const b = req.body || {};
  const w = await requestWithdrawal(req.rbot.id, { amount: b.amount, method: b.method, account: b.account });
  res.json({ ok: true, withdrawal: { id: w.id, amount: r2(w.amount), status: w.status } });
});

export default router;
