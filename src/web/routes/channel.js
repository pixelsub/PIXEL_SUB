// Admin API for Telegram channel posting.
import express from 'express';
import prisma from '../../db.js';
import { requireAuth } from '../auth.js';
import { num } from '../../utils.js';
import { emojiPlain } from '../../emoji.js';
import { getAllSettings, getSetting, setSettings } from '../../services/settings.js';
import { STOCK_COUNT, stockOf } from '../../services/stock.js';
import {
  asBrand, normalizeChannelId, testConnection, postTestMessage, postDailyStock, postProduct,
  postPriceUpdate, postSoldOut, postCustom, formatAnnouncement, deletePost, schedulerStatus, buildDailyStock,
} from '../../services/channel.js';
import { isRunning, refreshResellerBot } from '../../reseller/bots.js';

const router = express.Router();
router.use(requireAuth);

const KEYS = ['channel_id', 'channel_daily_enabled', 'channel_daily_time', 'channel_daily_show_soldout', 'channel_new_enabled', 'channel_daily_header', 'channel_footer', 'channel_website_url'];

function fail(res, e) {
  const status = { bad_request: 400, not_found: 404, no_channel: 400, no_bot: 400, empty: 400, not_member: 400, duplicate: 409 }[e.code] || 502;
  res.status(status).json({ error: e.message, code: e.code || 'error' });
}

// Block accidental double clicks: same manual post within 30 seconds.
async function recentDuplicate(kind, brand, where) {
  return prisma.channelPost.findFirst({
    where: { kind, brandBotId: brand?.id ?? null, ...where, status: { in: ['pending', 'sent'] }, createdAt: { gte: new Date(Date.now() - 30_000) } },
  });
}

// ---------------------------------------------------------------- brands

// A post can go to several shops at once: "main" and/or own-brand ids.
const ownBrands = () => prisma.resellerBot.findMany({ where: { isOwnBrand: true }, orderBy: { id: 'asc' } });

const brandOut = (b) => ({ id: b.id, name: b.shopName || `@${b.username}`, username: b.username, channelId: b.postChannelId, running: isRunning(b.id) });

async function findBrand(id) {
  const brand = /^\d{1,9}$/.test(String(id)) ? await prisma.resellerBot.findUnique({ where: { id: Number(id) } }) : null;
  if (!brand?.isOwnBrand) throw Object.assign(new Error('Brand not found'), { code: 'not_found' });
  return brand;
}

// Run one post for every ticked shop. One shop failing (bot stopped, no channel)
// must not stop the others, so each gets its own result.
async function postToTargets(req, res, { kind, dupWhere, duplicateError }, post) {
  const targets = [...new Set((req.body?.targets === undefined ? ['main'] : [].concat(req.body.targets)).map(String))];
  if (!targets.length) return res.status(400).json({ error: 'Tick at least one brand to post to' });
  const results = [];
  for (const target of targets) {
    const r = { target, name: target };
    results.push(r);
    try {
      const brand = target === 'main' ? null : await findBrand(target);
      r.name = brand ? brandOut(brand).name : await getSetting('shop_name');
      if (await recentDuplicate(kind, brand, dupWhere)) throw new Error(duplicateError);
      r.post = await asBrand(brand, post);
      r.ok = true;
    } catch (e) {
      r.ok = false;
      r.error = e.message;
    }
  }
  return res.json({ ok: results.every((r) => r.ok), results });
}

router.put('/brands/:id', async (req, res) => {
  try {
    const brand = await findBrand(req.params.id);
    const raw = String(req.body?.channel_id || '').trim();
    const id = normalizeChannelId(raw);
    if (raw && !id) return res.status(400).json({ error: 'Channel must be @username, a t.me link, or a numeric id like -1001234567890' });
    const updated = await prisma.resellerBot.update({ where: { id: brand.id }, data: { postChannelId: id } });
    await refreshResellerBot(brand.id);
    res.json({ ok: true, brand: brandOut(updated) });
  } catch (e) { fail(res, e); }
});

router.post('/brands/:id/test', async (req, res) => {
  try {
    const brand = await findBrand(req.params.id);
    res.json({ ok: true, ...(await asBrand(brand, () => testConnection(req.body?.channel_id))) });
  } catch (e) { res.json({ ok: false, error: e.message, code: e.code }); }
});

router.get('/', async (req, res) => {
  const s = await getAllSettings(true);
  const settings = Object.fromEntries(KEYS.map((k) => [k, s[k] ?? '']));
  const [posts, status, brands] = await Promise.all([
    prisma.channelPost.findMany({ orderBy: { id: 'desc' }, take: 40 }),
    schedulerStatus(),
    ownBrands(),
  ]);
  const brandNames = new Map(brands.map((b) => [b.id, brandOut(b).name]));
  const names = new Map((await prisma.product.findMany({
    where: { id: { in: posts.map((p) => p.productId).filter(Boolean) } }, select: { id: true, name: true },
  })).map((p) => [p.id, p.name]));
  res.json({
    settings,
    status,
    shopName: s.shop_name,
    brands: brands.map(brandOut),
    posts: posts.map((p) => ({ ...p, brandName: p.brandBotId ? brandNames.get(p.brandBotId) || 'Deleted brand' : s.shop_name, productName: p.productId ? names.get(p.productId) || `#${p.productId}` : null })),
  });
});

router.put('/settings', async (req, res) => {
  const b = req.body || {};
  const out = {};
  if (b.channel_id !== undefined) {
    out.channel_id = normalizeChannelId(b.channel_id);
    if (b.channel_id && !out.channel_id) return res.status(400).json({ error: 'Channel must be @username, a t.me link, or a numeric id like -1001234567890' });
  }
  if (b.channel_daily_time !== undefined) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(b.channel_daily_time).trim());
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return res.status(400).json({ error: 'Time must be HH:MM (24h), e.g. 10:00' });
    out.channel_daily_time = `${m[1].padStart(2, '0')}:${m[2]}`;
  }
  for (const k of ['channel_daily_enabled', 'channel_new_enabled', 'channel_daily_show_soldout']) {
    if (b[k] !== undefined) out[k] = b[k] === true || b[k] === 'true' ? 'true' : 'false';
  }
  for (const k of ['channel_daily_header', 'channel_footer']) {
    if (b[k] !== undefined) out[k] = String(b[k]).slice(0, 1000);
  }
  if (Object.keys(out).length) await setSettings(out);
  res.json({ ok: true, settings: out });
});

router.post('/test', async (req, res) => {
  try { res.json({ ok: true, ...(await testConnection(req.body?.channel_id)) }); }
  catch (e) { res.json({ ok: false, error: e.message, code: e.code }); }
});

router.post('/test-message', async (req, res) => {
  try { res.json({ ok: true, post: await postTestMessage(req.admin?.username) }); }
  catch (e) { fail(res, e); }
});

// Plain-text preview of today's stock post for the panel.
router.get('/preview/daily', async (req, res) => {
  try {
    const target = String(req.query.target || 'main');
    const brand = target === 'main' ? null : await findBrand(target);
    res.json(await asBrand(brand, buildDailyStock));
  } catch (e) { fail(res, e); }
});

// Products the channel can post about (same list the shop sells).
router.get('/products', async (req, res) => {
  const products = await prisma.product.findMany({
    where: { OR: [{ supplierId: null }, { supplierSelected: true }] },
    orderBy: [{ isActive: 'desc' }, { sortOrder: 'asc' }, { id: 'asc' }],
    include: STOCK_COUNT,
  });
  res.json({
    products: products.map((p) => ({
      id: p.id, name: p.name, emoji: emojiPlain(p.emoji), price: num(p.price), isActive: p.isActive,
      stock: p.usesStock ? stockOf(p) : null,
    })),
  });
});

router.post('/post/daily', async (req, res) => {
  const createdBy = req.admin?.username || 'admin';
  await postToTargets(req, res, {
    kind: 'daily_stock', dupWhere: { productId: null }, duplicateError: 'Today Stock was just posted — wait 30 seconds to post again.',
  }, () => postDailyStock({ createdBy }));
});

router.post('/post/product', async (req, res) => {
  const productId = Number(req.body?.productId);
  const type = String(req.body?.type || 'product');
  if (!Number.isInteger(productId)) return res.status(400).json({ error: 'Choose a product' });
  const kind = { product: 'product', price_update: 'price_update', sold_out: 'sold_out' }[type];
  if (!kind) return res.status(400).json({ error: 'Unknown post type' });
  const by = req.admin?.username || 'admin';
  await postToTargets(req, res, {
    kind, dupWhere: { productId }, duplicateError: 'This was just posted — wait 30 seconds to post it again.',
  }, () => {
    if (kind === 'price_update') return postPriceUpdate(productId, { oldPrice: req.body?.oldPrice, createdBy: by });
    if (kind === 'sold_out') return postSoldOut(productId, { createdBy: by });
    return postProduct(productId, { createdBy: by });
  });
});

router.post('/post/custom', async (req, res) => {
  const b = req.body || {};
  const websiteUrl = String(b.websiteUrl || '').trim();
  const createdBy = req.admin?.username || 'admin';
  // Remember the main shop's website link for next time.
  if (b.websiteButton && /^https?:\/\//i.test(websiteUrl)) await setSettings({ channel_website_url: websiteUrl.slice(0, 300) });
  await postToTargets(req, res, {
    kind: 'custom',
    dupWhere: { preview: formatAnnouncement(String(b.text || '').trim()).trim().slice(0, 300) },
    duplicateError: 'This message was just posted — wait 30 seconds to post it again.',
  }, () => postCustom({
    text: b.text, shopButton: Boolean(b.shopButton), websiteButton: Boolean(b.websiteButton), websiteUrl,
    buttonText: b.buttonText, buttonUrl: b.buttonUrl, createdBy,
  }));
});

router.post('/posts/:id/delete', async (req, res) => {
  try { res.json({ ok: true, ...(await deletePost(req.params.id)) }); }
  catch (e) { fail(res, e); }
});

export default router;
