// Admin: the shop owner's own extra brands. Each brand is another Telegram bot
// run by this server with the same products, stock and payment accounts, its
// own branding and its own prices. Admin login only.
import prisma from '../../db.js';
import logger from '../../logger.js';
import { asyncRouter } from '../async_router.js';
import { requireAuth } from '../auth.js';
import { num, startOfDay } from '../../utils.js';
import { emojiPlain } from '../../emoji.js';
import { STOCK_COUNT, stockOf } from '../../services/stock.js';
import {
  addBrandBot, updateResellerToken, setResellerBotActive, deleteResellerBot,
  startResellerBot, refreshResellerBot, isRunning, ResellerBotError,
} from '../../reseller/bots.js';
import { BrandingError, parseBranding, parseLogo } from '../../reseller/branding.js';
import { brandPriceOverrides, brandSellPrice, hiddenProductIds } from '../../reseller/context.js';

const router = asyncRouter((res, e) => {
  if (e instanceof ResellerBotError || e instanceof BrandingError) {
    return res.status(e.code === 'not_found' ? 404 : 400).json({ error: e.message });
  }
  logger.error({ err: e.message }, 'brands admin route failed');
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
});
router.use(requireAuth);

const r2 = (n) => Math.round(num(n) * 100) / 100;

function brandOut(b) {
  return {
    id: b.id,
    username: b.username,
    isActive: b.isActive,
    running: isRunning(b.id),
    status: b.status,
    lastError: b.lastError,
    shopName: b.shopName,
    supportUsername: b.supportUsername,
    channelUrl: b.channelUrl,
    websiteUrl: b.websiteUrl,
    extraContact: b.extraContact,
    premiumEmoji: b.premiumEmoji,
    welcomeMessage: b.welcomeMessage,
    shopIntro: b.shopIntro,
    supportText: b.supportText,
    faqText: b.faqText,
    paidMessage: b.paidMessage,
    logoUrl: b.logoMime ? `/reseller-logo/${b.id}?v=${b.logoVersion}` : null,
    markupPct: num(b.markupPct),
    createdAt: b.createdAt,
  };
}

// ---------------------------------------------------------------- report

const emptySums = () => ({ orders: new Set(), sales: 0, cost: 0, resellerShare: 0, missingCost: 0 });
const PERIODS = ['today', 'month', 'all'];
const emptyRow = () => Object.fromEntries(PERIODS.map((p) => [p, emptySums()]));

// Sales and profit split by where the order was placed: the main shop, each own
// brand, resellers' bots and the reseller API. Uses the cost stored on each
// order line at the time of sale. Wallet top-ups are not sales.
async function salesReport(brands) {
  const today = startOfDay();
  // First day of the Bangladesh month ("today" is midnight in Dhaka, UTC+6).
  const dayOfMonth = new Date(today.getTime() + 6 * 60 * 60 * 1000).getUTCDate();
  const month = new Date(today.getTime() - (dayOfMonth - 1) * 24 * 60 * 60 * 1000);
  const lines = await prisma.orderItem.findMany({
    where: { order: { status: { in: ['PAID', 'DELIVERED'] }, kind: 'PURCHASE' } },
    select: { quantity: true, lineTotal: true, unitCost: true, order: { select: { id: true, paidAt: true, createdAt: true, resellerBotId: true, resellerProfit: true, apiKeyId: true } } },
  });

  const brandIds = new Set(brands.map((b) => b.id));
  const rows = new Map([['main', emptyRow()], ...brands.map((b) => [b.id, emptyRow()]), ['resellers', emptyRow()], ['api', emptyRow()]]);
  const total = emptyRow();

  for (const l of lines) {
    const o = l.order;
    const key = o.resellerBotId ? (brandIds.has(o.resellerBotId) ? o.resellerBotId : 'resellers') : o.apiKeyId ? 'api' : 'main';
    const at = o.paidAt || o.createdAt;
    for (const p of PERIODS) {
      if ((p === 'today' && at < today) || (p === 'month' && at < month)) continue;
      for (const s of [rows.get(key)[p], total[p]]) {
        s.sales += num(l.lineTotal);
        s.cost += num(l.unitCost) * l.quantity;
        if (num(l.unitCost) === 0) s.missingCost += 1;
        if (!s.orders.has(o.id)) { s.orders.add(o.id); s.resellerShare += num(o.resellerProfit); }
      }
    }
  }

  const out = (row) => Object.fromEntries(PERIODS.map((p) => {
    const s = row[p];
    return [p, { orders: s.orders.size, sales: r2(s.sales), cost: r2(s.cost), resellerShare: r2(s.resellerShare), profit: r2(s.sales - s.cost - s.resellerShare), missingCost: s.missingCost }];
  }));
  return { rows: [...rows].map(([key, row]) => ({ key, ...out(row) })), total: out(total) };
}

router.get('/', async (req, res) => {
  const brands = await prisma.resellerBot.findMany({ where: { isOwnBrand: true }, orderBy: { id: 'asc' } });
  const [report, customers] = await Promise.all([
    salesReport(brands),
    prisma.resellerCustomer.groupBy({ by: ['botId'], where: { botId: { in: brands.map((b) => b.id) } }, _count: { _all: true } }),
  ]);
  const custMap = new Map(customers.map((c) => [c.botId, c._count._all]));
  res.json({ brands: brands.map((b) => ({ ...brandOut(b), customers: custMap.get(b.id) || 0 })), report });
});

router.post('/', async (req, res) => {
  const { token, shopName, supportUsername, channelUrl } = req.body || {};
  const branding = parseBranding({ shopName, supportUsername, channelUrl });
  res.json({ ok: true, ...(await addBrandBot({ token, branding })) });
});

// ---------------------------------------------------------------- one brand

// Everything below works on own brands only, never on a reseller's bot.
router.param('id', async (req, res, next, value) => {
  try {
    const brand = /^\d{1,9}$/.test(value) ? await prisma.resellerBot.findUnique({ where: { id: Number(value) } }) : null;
    if (!brand?.isOwnBrand) return res.status(404).json({ error: 'Brand not found' });
    req.brand = brand;
    return next();
  } catch (e) { return next(e); }
});

async function save(req, res, data) {
  const updated = await prisma.resellerBot.update({ where: { id: req.brand.id }, data });
  await refreshResellerBot(updated.id);
  res.json({ ok: true, brand: brandOut(updated) });
}

router.get('/:id', async (req, res) => {
  const b = req.brand;
  const hidden = hiddenProductIds(b);
  const fixed = brandPriceOverrides(b);
  const products = await prisma.product.findMany({
    where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], include: STOCK_COUNT,
  });
  res.json({
    brand: brandOut(b),
    products: products.map((p) => ({
      id: p.id, name: p.name, emoji: emojiPlain(p.emoji),
      cost: r2(p.cost), shopPrice: r2(p.price),
      fixedPrice: fixed.get(p.id) ?? null, price: brandSellPrice(p, b),
      stock: p.usesStock ? stockOf(p) : null,
      hidden: hidden.has(p.id),
    })),
  });
});

router.put('/:id/branding', (req, res) => save(req, res, parseBranding(req.body || {})));

router.put('/:id/pricing', async (req, res) => {
  const { markupPct, prices, hiddenProducts } = req.body || {};
  const markup = Number(markupPct);
  if (!Number.isFinite(markup) || markup < -90 || markup > 300) throw new BrandingError('Price difference must be between -90% and 300%');
  const overrides = {};
  for (const [id, value] of Object.entries(prices || {})) {
    if (value === null || value === '') continue; // no fixed price
    const price = Number(value);
    if (!/^\d+$/.test(id) || !Number.isFinite(price) || price < 0.01 || price > 100000) throw new BrandingError('Every price must be a number above 0 (or empty)');
    overrides[id] = r2(price);
  }
  const hidden = [...new Set((Array.isArray(hiddenProducts) ? hiddenProducts : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  await save(req, res, { markupPct: r2(markup), priceOverrides: JSON.stringify(overrides), hiddenProducts: hidden.join(',') });
});

router.post('/:id/logo', (req, res) => save(req, res, { ...parseLogo(req.body?.dataUrl), logoVersion: { increment: 1 } }));
router.delete('/:id/logo', (req, res) => save(req, res, { logoData: null, logoMime: '', logoVersion: { increment: 1 } }));

router.post('/:id/active', async (req, res) => res.json({ ok: true, ...(await setResellerBotActive(req.brand.id, req.body?.active !== false)) }));
router.post('/:id/restart', async (req, res) => res.json({ ok: true, ...(await startResellerBot(req.brand.id)) }));
router.post('/:id/token', async (req, res) => res.json({ ok: true, ...(await updateResellerToken(req.brand.id, req.body?.token)) }));
router.delete('/:id', async (req, res) => { await deleteResellerBot(req.brand.id); res.json({ ok: true }); });

export default router;
