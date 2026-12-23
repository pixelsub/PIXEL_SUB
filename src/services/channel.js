// Telegram channel auto-posting: daily "Today's Stock", new product
// announcements, and manual posts from the admin panel.
//
// Reliability rules:
//  • Automatic posts claim a unique ChannelPost.dedupeKey BEFORE sending, so a
//    restart, a retry or a second running instance can never post twice.
//  • The scheduler is a 60s tick that works out "what should have been posted
//    by now" from the database, so a restart at 09:59 or 10:01 still posts the
//    daily stock (within a catch-up window) — no in-memory timers to lose.
//  • A post that may or may not have reached Telegram (crash mid-send) is
//    marked "unknown" and never retried automatically: a missing post is
//    better than a duplicate.
import { InlineKeyboard, GrammyError } from 'grammy';
import prisma from '../db.js';
import config from '../config.js';
import logger from '../logger.js';
import { bot } from '../bot/instance.js';
import { emojiHtml, productButton, UI } from '../emoji.js';
import { escapeHtml, money, num, sleep } from '../utils.js';
import { DEFAULT_SETTINGS, getAllSettings, getSetting, setSetting } from './settings.js';
import { STOCK_COUNT, stockOf } from './stock.js';
import { applyTenantPricing, currentTenant, hiddenProductIds, runAsTenant } from '../reseller/context.js';
import { running } from '../reseller/registry.js';

export const TIMEZONE = 'Asia/Dhaka';
const DAILY_CATCHUP_MS = 4 * 60 * 60 * 1000; // still post up to 4h after the set time
const DAILY_INTERVAL_DAYS = 2; // auto stock post every 2nd day (1 day gap)
const DAILY_MAX_FAILURES = 3; // per day, then stop and alert admins
const NEW_PRODUCT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // never announce older products
const COMBINE_NEW_ABOVE = 3; // more new products at once → one combined post
const STUCK_PENDING_MS = 10 * 60 * 1000;
const MAX_TEXT = 3900; // Telegram limit is 4096; leave room for entities

// ---------------------------------------------------------------- brands
//
// Manual posts can also go to the channels of the owner's own brands. Inside
// asBrand() everything below (bot, channel, prices, hidden products, shop name,
// buttons) is that brand's; outside it, the main shop's. The scheduler never
// runs inside asBrand(), so automatic posts stay main-shop only.

export function asBrand(brand, fn) {
  if (!brand) return fn();
  const entry = running.get(brand.id);
  if (!entry) throw new ChannelError(`@${brand.username} is not running. Start it in Admin → Brands first.`, 'no_bot');
  return runAsTenant(entry.tenant, fn);
}

// The bot that posts for the current shop. Never falls back to the main bot
// for a brand: that would post under the wrong name.
function activeBot() {
  const tenant = currentTenant();
  const b = tenant ? running.get(tenant.id)?.bot : bot;
  if (!b) throw new ChannelError(tenant ? `@${tenant.username} is not running.` : 'BOT_TOKEN is not set.', 'no_bot');
  return b;
}

// ---------------------------------------------------------------- helpers

export class ChannelError extends Error {
  constructor(message, code = 'channel_error') { super(message); this.code = code; }
}

// Accept "@name", "name", "https://t.me/name", or a numeric "-100…" id.
export function normalizeChannelId(input) {
  let s = String(input || '').trim();
  if (!s) return '';
  s = s.replace(/^(https?:\/\/)?(www\.)?(t|telegram)\.me\//i, '').replace(/^tg:\/\/resolve\?domain=/i, '');
  s = s.split(/[/?#]/)[0];
  if (/^-?\d+$/.test(s)) return s;
  s = s.replace(/^@/, '');
  return /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(s) ? '@' + s : '';
}

// Date/time parts in Asia/Dhaka, independent of the server's timezone.
export function dhakaNow(date = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(date).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

function parseTime(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return 10 * 60;
  return Number(m[1]) * 60 + Number(m[2]);
}

function prettyDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: TIMEZONE, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(date);
}

let botUsername = null;
export async function getBotUsername() {
  if (botUsername) return botUsername;
  if (!bot) return null;
  try { botUsername = bot.botInfo.username; } catch { /* not initialised yet */ }
  if (!botUsername) botUsername = (await bot.api.getMe()).username;
  return botUsername;
}

async function shopUrl(payload) {
  const u = currentTenant()?.username || (await getBotUsername());
  return u ? `https://t.me/${u}${payload ? `?start=${payload}` : ''}` : null;
}

async function shopKeyboard(payload, label = '🛒 Shop Now') {
  const url = await shopUrl(payload);
  return url ? new InlineKeyboard().url(label, url) : undefined;
}

// Products the shop is actually selling (same rules as the bot's Shop).
async function listedProducts(where = {}) {
  const products = await prisma.product.findMany({
    where: { isActive: true, OR: [{ supplierId: null }, { supplierSelected: true }], ...where },
    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    include: { category: true, ...STOCK_COUNT },
  });
  const tenant = currentTenant();
  if (!tenant) return products;
  const hidden = hiddenProductIds(tenant);
  return products.filter((p) => !hidden.has(p.id)).map((p) => applyTenantPricing(p, tenant));
}

const inStock = (p) => !p.usesStock || stockOf(p) > 0;

// Split long text on line boundaries into Telegram-sized chunks.
function chunkText(text) {
  const out = [];
  let cur = '';
  for (const line of text.split('\n')) {
    if (cur && (cur + '\n' + line).length > MAX_TEXT) { out.push(cur); cur = line; }
    else cur = cur ? cur + '\n' + line : line;
  }
  if (cur) out.push(cur);
  return out;
}

// ---------------------------------------------------------------- formatting

// Visual building blocks shared by every post. The premium USDT coin marks
// prices; 📊 is upgraded to the premium chart icon by decorateHtml.
const DIVIDER = '━━━━━━━━━━━━━━━━━━';
const PRICE_ICON = `<tg-emoji emoji-id="${UI.usdt}">💲</tg-emoji>`;
export const DEFAULT_DAILY_HEADER = "🔔 <b>{shop_name} • TODAY'S STOCK UPDATE</b>";
const OLD_DAILY_HEADER = "📦 <b>Today's Stock</b>"; // first default — upgraded automatically

// "🟢 LIVE • 🕐 09 Nov 2026 • 10:00 AM (GMT+6)"
function liveStamp(date = new Date()) {
  const day = new Intl.DateTimeFormat('en-GB', { timeZone: TIMEZONE, day: '2-digit', month: 'short', year: 'numeric' }).format(date);
  const time = new Intl.DateTimeFormat('en-US', { timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', hour12: true }).format(date);
  return `🟢 <b>LIVE</b> • 🕐 ${escapeHtml(day)} • ${escapeHtml(time)} (GMT+6)`;
}

// Two-line product entry:
//   <emoji> Name
//      └ 💲 $1.30  •  📊 36 in stock
function productLines(p) {
  const qty = !p.usesStock ? '♾️ Always available' : stockOf(p) > 0 ? `📊 ${stockOf(p)} in stock` : '❌ Sold out';
  return [
    `${emojiHtml(p.emoji)} <b>${escapeHtml(p.name)}</b>`,
    `   └ ${PRICE_ICON} <b>${money(num(p.price))}</b>  •  ${qty}`,
  ];
}

async function headerLine(template) {
  const shop = escapeHtml(String(await getSetting('shop_name')).toUpperCase());
  const t = !template || template.trim() === OLD_DAILY_HEADER ? DEFAULT_DAILY_HEADER : template;
  return t.replace(/\{shop_name\}/g, shop);
}

export async function buildDailyStock() {
  const saved = await getAllSettings();
  // The saved header/footer are written for the main shop and may name it or
  // link to it, so a brand's post uses the neutral defaults.
  const s = currentTenant()
    ? { ...saved, channel_daily_header: DEFAULT_DAILY_HEADER, channel_footer: DEFAULT_SETTINGS.channel_footer }
    : saved;
  const showSoldOut = s.channel_daily_show_soldout === 'true';
  const all = await listedProducts();
  const available = all.filter(inStock);
  const soldOut = showSoldOut ? all.filter((p) => !inStock(p)) : [];
  const lines = [await headerLine(s.channel_daily_header), liveStamp(), DIVIDER, ''];
  if (available.length) {
    lines.push('✅ <b>AVAILABLE NOW</b>', '');
    for (const p of available) lines.push(...productLines(p), '');
  }
  if (soldOut.length) {
    lines.push('❌ <b>SOLD OUT</b>', '');
    for (const p of soldOut) lines.push(`${emojiHtml(p.emoji)} <s>${escapeHtml(p.name)}</s>`);
    lines.push('');
  }
  if (s.channel_footer) lines.push(DIVIDER, s.channel_footer);
  return { text: lines.join('\n').trim(), count: available.length + soldOut.length };
}

function productBlock(p, title) {
  const desc = p.description ? `\n${escapeHtml(p.description.length > 350 ? p.description.slice(0, 347) + '…' : p.description)}\n` : '';
  return [title, DIVIDER, '', ...productLines(p), desc].join('\n').trimEnd();
}

// ---------------------------------------------------------------- sending

async function channelId() {
  const tenant = currentTenant();
  const id = tenant ? tenant.postChannelId : await getSetting('channel_id');
  if (!id) throw new ChannelError('No channel configured. Set the channel in Admin → Channel.', 'no_channel');
  activeBot();
  return id;
}

async function sendOne(chatId, text, keyboard) {
  const opts = { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...(keyboard ? { reply_markup: keyboard } : {}) };
  for (let attempt = 0; ; attempt++) {
    try {
      return await activeBot().api.sendMessage(chatId, text, opts);
    } catch (e) {
      const retryAfter = e instanceof GrammyError ? e.parameters?.retry_after : null;
      if (retryAfter && attempt < 2) { await sleep((retryAfter + 1) * 1000); continue; }
      throw e;
    }
  }
}

// Claim (when a dedupeKey is given), send, record. Returns the ChannelPost row.
// { skipped: true } when the key was already claimed.
async function publish({ kind, dedupeKey = null, productIds = [], text, keyboard, createdBy = 'auto' }) {
  const chatId = await channelId();
  const brandBotId = currentTenant()?.id ?? null;
  const pid = productIds.length === 1 ? productIds[0] : null;
  let rows;
  try {
    rows = dedupeKey
      ? await prisma.$transaction(
          (Array.isArray(dedupeKey) ? dedupeKey : [dedupeKey]).map((k, i) =>
            prisma.channelPost.create({ data: { kind, dedupeKey: k, productId: Array.isArray(dedupeKey) ? productIds[i] ?? null : pid, chatId, brandBotId, preview: text.slice(0, 300), createdBy } })
          )
        )
      : [await prisma.channelPost.create({ data: { kind, productId: pid, chatId, brandBotId, preview: text.slice(0, 300), createdBy } })];
  } catch (e) {
    if (e.code === 'P2002') return { skipped: true };
    throw e;
  }
  const ids = rows.map((r) => r.id);
  const messageIds = [];
  try {
    const parts = chunkText(text);
    for (let i = 0; i < parts.length; i++) {
      const msg = await sendOne(chatId, parts[i], i === parts.length - 1 ? keyboard : undefined);
      messageIds.push(msg.message_id);
      if (i < parts.length - 1) await sleep(1100);
    }
    await prisma.channelPost.updateMany({ where: { id: { in: ids } }, data: { status: 'sent', sentAt: new Date(), messageIds: messageIds.join(',') } });
    logger.info({ kind, dedupeKey, messages: messageIds.length }, 'channel post sent');
    return { ...rows[0], status: 'sent', messageIds: messageIds.join(',') };
  } catch (e) {
    const error = String(e.description || e.message).slice(0, 500);
    // Free the dedupe key so a later attempt may retry. If part of a long post
    // already went out, keep the key: never risk a duplicate.
    for (const r of rows) {
      await prisma.channelPost.update({
        where: { id: r.id },
        data: {
          status: 'failed',
          error,
          messageIds: messageIds.join(','),
          ...(r.dedupeKey && !messageIds.length ? { dedupeKey: `${r.dedupeKey}#failed#${r.id}` } : {}),
        },
      }).catch(() => {});
    }
    logger.warn({ kind, dedupeKey, err: error }, 'channel post failed');
    throw new ChannelError(error, 'telegram_error');
  }
}

// ---------------------------------------------------------------- post types

export async function postDailyStock({ createdBy = 'auto', dedupeKey = null } = {}) {
  const { text, count } = await buildDailyStock();
  if (!count) {
    if (dedupeKey) await prisma.channelPost.create({ data: { kind: 'daily_stock', dedupeKey, chatId: await channelId(), status: 'skipped', error: 'No products in stock', createdBy } }).catch(() => {});
    throw new ChannelError('No products to post — nothing is in stock.', 'empty');
  }
  return publish({ kind: 'daily_stock', dedupeKey, text, keyboard: await shopKeyboard('shop'), createdBy });
}

// Weekly-reward winners announcement (built by services/weekly_rewards.js).
export async function postWeeklyWinners(text, dedupeKey) {
  return publish({ kind: 'weekly_winners', dedupeKey, text, keyboard: await shopKeyboard('shop'), createdBy: 'auto' });
}

async function loadProduct(productId) {
  const p = await prisma.product.findUnique({ where: { id: Number(productId) }, include: STOCK_COUNT });
  if (!p) throw new ChannelError('Product not found', 'not_found');
  const tenant = currentTenant();
  if (tenant && hiddenProductIds(tenant).has(p.id)) throw new ChannelError('This product is hidden in this brand.', 'bad_request');
  return applyTenantPricing(p, tenant);
}

export async function postProduct(productId, { createdBy = 'admin', kind = 'product', dedupeKey = null } = {}) {
  const p = await loadProduct(productId);
  const title = kind === 'new_product' ? '🆕 <b>NEW PRODUCT ADDED</b>' : '🛍 <b>AVAILABLE NOW</b>';
  return publish({ kind, dedupeKey, productIds: [p.id], text: productBlock(p, title), keyboard: inStock(p) ? await shopKeyboard(`p_${p.id}`) : await shopKeyboard('shop', '🛍 Browse the shop'), createdBy });
}

export async function postPriceUpdate(productId, { oldPrice = null, createdBy = 'admin' } = {}) {
  const p = await loadProduct(productId);
  const now = num(p.price);
  // The typed old price is the main shop's; it means nothing next to a brand's
  // own, different price.
  const comparable = p.shopPrice === undefined || num(p.shopPrice) === now;
  const old = comparable && oldPrice != null && oldPrice !== '' && Number.isFinite(Number(oldPrice)) ? Number(oldPrice) : null;
  const tag = old != null && old > now ? '🔥 <b>PRICE DROP</b>' : '💲 <b>PRICE UPDATE</b>';
  const priceLine = old != null && old !== now ? `<s>${money(old)}</s> ➡ <b>${money(now)}</b>` : `<b>${money(now)}</b>`;
  const qty = !p.usesStock ? '♾️ Always available' : stockOf(p) > 0 ? `📊 ${stockOf(p)} in stock` : '❌ Sold out';
  const text = [
    tag, DIVIDER, '',
    `${emojiHtml(p.emoji)} <b>${escapeHtml(p.name)}</b>`,
    `   └ ${PRICE_ICON} ${priceLine}  •  ${qty}`,
  ].join('\n');
  return publish({ kind: 'price_update', productIds: [p.id], text, keyboard: inStock(p) ? await shopKeyboard(`p_${p.id}`) : undefined, createdBy });
}

export async function postSoldOut(productId, { createdBy = 'admin' } = {}) {
  const p = await loadProduct(productId);
  const text = [
    '❌ <b>SOLD OUT</b>', DIVIDER, '',
    `${emojiHtml(p.emoji)} <s>${escapeHtml(p.name)}</s>`,
    '',
    '🔔 Restock coming soon — check the shop for other products!',
  ].join('\n');
  return publish({ kind: 'sold_out', productIds: [p.id], text, keyboard: await shopKeyboard('shop', '🛍 Browse the shop'), createdBy });
}

// Easy formatting for custom announcements (HTML still works as before):
//   **text**        → bold
//   lines with ">"  → one quote box (Telegram <blockquote>)
export function formatAnnouncement(text) {
  const out = [];
  let quote = [];
  const flush = () => { if (quote.length) { out.push(`<blockquote>${quote.join('\n')}</blockquote>`); quote = []; } };
  for (const line of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
    const m = /^\s*>\s?(.*)$/.exec(line);
    if (m) quote.push(m[1]);
    else { flush(); out.push(line); }
  }
  flush();
  return out.join('\n').replace(/\*\*([^*\n][^\n]*?)\*\*/g, '<b>$1</b>');
}

export const DEFAULT_WEBSITE_URL = 'https://reseller.pixelsub.shop';

export async function postCustom({ text, shopButton = false, websiteButton = false, websiteUrl = '', buttonText = '', buttonUrl = '', createdBy = 'admin' }) {
  const body = formatAnnouncement(String(text || '').trim()).trim();
  if (!body) throw new ChannelError('Message text is required', 'bad_request');
  if (body.length > 4000) throw new ChannelError('Message is too long (max 4000 characters)', 'bad_request');
  const kb = new InlineKeyboard();
  let hasButton = false;
  if (buttonText && buttonUrl) {
    if (!/^https?:\/\/|^tg:\/\//i.test(buttonUrl)) throw new ChannelError('Button link must start with https://', 'bad_request');
    kb.url(String(buttonText).slice(0, 60), buttonUrl).row();
    hasButton = true;
  }
  // "Order Now" (bot) and "Website" sit side by side on one row.
  if (shopButton) {
    const url = await shopUrl('shop');
    if (url) { kb.url('🤖 Order Now', url); hasButton = true; }
  }
  const tenant = currentTenant();
  if (websiteButton && tenant) {
    // A brand links to its own website, or shows no Website button at all.
    if (/^https?:\/\//i.test(tenant.websiteUrl || '')) { kb.url('🌐 Website', tenant.websiteUrl); hasButton = true; }
  } else if (websiteButton) {
    const site = String(websiteUrl || (await getSetting('channel_website_url')) || DEFAULT_WEBSITE_URL).trim();
    if (!/^https?:\/\//i.test(site)) throw new ChannelError('Website link must start with https://', 'bad_request');
    kb.url('🌐 Website', site);
    hasButton = true;
  }
  return publish({ kind: 'custom', text: body, keyboard: hasButton ? kb : undefined, createdBy });
}

export async function postTestMessage(createdBy = 'admin') {
  const shop = await getSetting('shop_name');
  return publish({ kind: 'test', text: `✅ <b>${escapeHtml(shop)}</b> is connected to this channel.\n${currentTenant() ? 'Stock updates and announcements' : 'Automatic stock updates'} will appear here.`, createdBy });
}

// Delete a post's messages from the channel.
export async function deletePost(postId) {
  const post = await prisma.channelPost.findUnique({ where: { id: Number(postId) } });
  if (!post) throw new ChannelError('Post not found', 'not_found');
  if (post.chatId.startsWith('inline:')) throw new ChannelError('Posts made with inline mode can only be deleted in Telegram.', 'bad_request');
  // Only the bot that posted it may delete it.
  const api = (post.brandBotId ? running.get(post.brandBotId)?.bot : bot)?.api;
  if (!api) throw new ChannelError(post.brandBotId ? "This brand's bot is not running. Start it in Admin → Brands first." : 'BOT_TOKEN is not set.', 'no_bot');
  const ids = post.messageIds.split(',').filter(Boolean).map(Number);
  for (const mid of ids) {
    try { await api.deleteMessage(post.chatId, mid); }
    catch (e) { if (!/message to delete not found/i.test(e.description || e.message)) throw new ChannelError(e.description || e.message, 'telegram_error'); }
  }
  await prisma.channelPost.updateMany({ where: { messageIds: post.messageIds, chatId: post.chatId, status: 'sent' }, data: { status: 'deleted' } });
  return { deleted: ids.length };
}

// Can the bot post in this channel? Returns details for the admin panel.
export async function testConnection(rawId) {
  const { api } = activeBot();
  const id = normalizeChannelId(rawId ?? (await channelId()));
  if (!id) throw new ChannelError('Enter a channel username (@mychannel) or numeric id (-100…).', 'bad_request');
  let chat;
  try { chat = await api.getChat(id); }
  catch (e) { throw new ChannelError(`Channel not found or the bot isn't a member: ${e.description || e.message}`, 'not_found'); }
  const me = await api.getMe();
  let member;
  try { member = await api.getChatMember(chat.id, me.id); }
  catch (e) { throw new ChannelError(`Bot is not in this channel: ${e.description || e.message}`, 'not_member'); }
  const isAdmin = member.status === 'administrator' || member.status === 'creator';
  const canPost = chat.type === 'channel' ? isAdmin && (member.status === 'creator' || member.can_post_messages !== false) : ['administrator', 'creator', 'member'].includes(member.status);
  return {
    id,
    chatId: String(chat.id),
    title: chat.title,
    username: chat.username || null,
    type: chat.type,
    botStatus: member.status,
    canPost,
    canDelete: isAdmin && (member.status === 'creator' || member.can_delete_messages !== false),
    hint: canPost ? null : 'Add the bot as an administrator of the channel with “Post messages” permission.',
  };
}

// ---------------------------------------------------------------- automation

let announceTimer = null;
// Called right after anything that can make a product newly sellable; the
// minute sweep is the safety net if this is missed (e.g. a restart).
export function queueNewProductCheck(delayMs = 4000) {
  if (!bot) return;
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => {
    announceNewProducts().catch((e) => logger.warn({ err: e.message }, 'new product announce failed'));
    announceNewProductsToUsers().catch((e) => logger.warn({ err: e.message }, 'new product user DM failed'));
  }, delayMs);
}

// ---- Direct messages to every user when a new product goes on sale ----------
// Independent of the channel. "Already told users" is tracked in settings (not
// ChannelPost) so the channel history stays clean. Ids are claimed BEFORE
// sending, so a crash or second tick can never message users twice.
let notifyingUsers = false;
export async function announceNewProductsToUsers() {
  if (notifyingUsers || !bot) return { notified: 0 };
  notifyingUsers = true;
  try {
    const s = await getAllSettings();
    if (s.user_new_enabled !== 'true') return { notified: 0 };
    // First run: start from "now" so existing products are never blasted out.
    if (!s.user_new_since) { await setSetting('user_new_since', new Date().toISOString()); return { notified: 0 }; }
    const since = new Date(Math.max(new Date(s.user_new_since).getTime(), Date.now() - NEW_PRODUCT_WINDOW_MS));
    const told = new Set(String(s.user_new_notified || '').split(',').filter(Boolean));
    const fresh = (await listedProducts({ createdAt: { gte: since } })).filter((p) => inStock(p) && !told.has(String(p.id)));
    if (!fresh.length) return { notified: 0 };
    await setSetting('user_new_notified', [...told, ...fresh.map((p) => p.id)].slice(-500).join(','));

    let text, keyboard;
    if (fresh.length > COMBINE_NEW_ABOVE) {
      text = ['🆕 <b>New Products Added!</b>', '', ...fresh.flatMap((p) => [...productLines(p), ''])].join('\n').trim();
      keyboard = { inline_keyboard: [[{ text: '🛍️ Shop', callback_data: 'shop' }]] };
    }
    const users = await prisma.user.findMany({ where: { isBanned: false }, select: { telegramId: true } });
    const batches = text ? [{ text, keyboard }] : fresh.map((p) => ({
      text: productBlock(p, '🆕 <b>New Product Added!</b>'),
      keyboard: { inline_keyboard: [[productButton(p, 'Buy Now', `p:${p.id}`, { style: 'success' })]] },
    }));
    for (const b of batches) {
      for (const u of users) {
        try { await bot.api.sendMessage(u.telegramId.toString(), b.text, { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: b.keyboard }); } catch { /* blocked the bot */ }
        await sleep(40);
      }
    }
    logger.info({ products: fresh.length, users: users.length }, 'new product DM sent');
    return { notified: fresh.length };
  } finally {
    notifyingUsers = false;
  }
}

async function installedAt() {
  let v = await getSetting('channel_installed_at');
  if (!v) { v = new Date().toISOString(); await setSetting('channel_installed_at', v); }
  return new Date(v);
}

let announcing = false;
export async function announceNewProducts() {
  if (announcing) return { posted: 0 };
  announcing = true;
  try {
    const s = await getAllSettings();
    if (s.channel_new_enabled !== 'true' || !s.channel_id || !bot) return { posted: 0 };
    const since = new Date(Math.max((await installedAt()).getTime(), Date.now() - NEW_PRODUCT_WINDOW_MS));
    const candidates = (await listedProducts({ createdAt: { gte: since } })).filter(inStock);
    if (!candidates.length) return { posted: 0 };
    const done = new Set((await prisma.channelPost.findMany({
      where: { dedupeKey: { in: candidates.map((p) => `new:${p.id}`) } },
      select: { dedupeKey: true },
    })).map((r) => r.dedupeKey));
    const fresh = candidates.filter((p) => !done.has(`new:${p.id}`));
    if (!fresh.length) return { posted: 0 };

    if (fresh.length > COMBINE_NEW_ABOVE) {
      // Many at once (e.g. "Add all in stock" for a supplier): one combined post.
      const lines = ['🆕 <b>NEW PRODUCTS ADDED</b>', liveStamp(), DIVIDER, ''];
      for (const p of fresh) lines.push(...productLines(p), '');
      if (s.channel_footer) lines.push(DIVIDER, s.channel_footer);
      const r = await publish({ kind: 'new_product', dedupeKey: fresh.map((p) => `new:${p.id}`), productIds: fresh.map((p) => p.id), text: lines.join('\n'), keyboard: await shopKeyboard('shop') });
      return { posted: r.skipped ? 0 : fresh.length };
    }
    let posted = 0;
    for (const p of fresh) {
      const r = await postProduct(p.id, { kind: 'new_product', dedupeKey: `new:${p.id}`, createdBy: 'auto' });
      if (!r.skipped) posted++;
      await sleep(1100);
    }
    return { posted };
  } finally {
    announcing = false;
  }
}

let dailyAlerted = '';
export async function runDailyIfDue(now = new Date()) {
  const s = await getAllSettings();
  if (s.channel_daily_enabled !== 'true' || !s.channel_id || !bot) return { due: false };
  const { date, minutes } = dhakaNow(now);
  const at = parseTime(s.channel_daily_time);
  if (minutes < at || (minutes - at) * 60000 > DAILY_CATCHUP_MS) return { due: false };
  const key = `daily:${date}`;
  if (await prisma.channelPost.findUnique({ where: { dedupeKey: key } })) return { due: false, done: true };
  // Post every DAILY_INTERVAL_DAYS days (1 day gap) instead of every day.
  const last = await prisma.channelPost.findFirst({
    where: { kind: 'daily_stock', dedupeKey: { startsWith: 'daily:' }, status: { in: ['sent', 'deleted'] } },
    orderBy: { dedupeKey: 'desc' },
  });
  if (last) {
    const lastDate = /^daily:(\d{4}-\d{2}-\d{2})$/.exec(last.dedupeKey)?.[1];
    if (lastDate && (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${lastDate}T00:00:00Z`)) / 86400000 < DAILY_INTERVAL_DAYS) {
      return { due: false, skippedGap: true };
    }
  }
  const failures = await prisma.channelPost.count({ where: { dedupeKey: { startsWith: `${key}#failed#` } } });
  if (failures >= DAILY_MAX_FAILURES) {
    if (dailyAlerted !== date) {
      dailyAlerted = date;
      const { notifyAdmins } = await import('../bot/delivery.js');
      const last = await prisma.channelPost.findFirst({ where: { dedupeKey: { startsWith: `${key}#failed#` } }, orderBy: { id: 'desc' } });
      await notifyAdmins(`⚠️ <b>Daily channel post failed</b> ${DAILY_MAX_FAILURES} times today.\n<code>${escapeHtml(last?.error || '')}</code>\nFix it in Admin → Channel, then use “Post Today Stock now”.`).catch(() => {});
    }
    return { due: true, gaveUp: true };
  }
  try {
    const r = await postDailyStock({ dedupeKey: key });
    return { due: true, posted: !r.skipped };
  } catch (e) {
    return { due: true, error: e.message };
  }
}

// Pending rows left by a crash mid-send: we can't know if Telegram got them,
// so close them as "unknown" (keeping the key) instead of retrying.
async function closeStuckPending() {
  await prisma.channelPost.updateMany({
    where: { status: 'pending', createdAt: { lt: new Date(Date.now() - STUCK_PENDING_MS) } },
    data: { status: 'unknown', error: 'Interrupted while sending (server restart?) — not retried to avoid a duplicate.' },
  });
}

let timer = null;
let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    await closeStuckPending();
    await runDailyIfDue();
    await announceNewProducts();
    await announceNewProductsToUsers();
  } catch (e) {
    logger.warn({ err: e.message }, 'channel scheduler tick failed');
  } finally {
    ticking = false;
  }
}

export function startChannelScheduler() {
  if (!bot) { logger.warn('Channel scheduler disabled (no BOT_TOKEN)'); return; }
  installedAt().catch(() => {});
  logger.info({ timezone: TIMEZONE }, 'Starting channel auto-post scheduler');
  timer = setInterval(tick, 60 * 1000);
  setTimeout(tick, 15 * 1000);
}

export function stopChannelScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
  clearTimeout(announceTimer);
}

// Status for the admin panel.
export async function schedulerStatus() {
  const s = await getAllSettings();
  const { date, minutes } = dhakaNow();
  const today = await prisma.channelPost.findUnique({ where: { dedupeKey: `daily:${date}` } });
  return {
    timezone: TIMEZONE,
    now: dhakaNow(),
    dailyTime: s.channel_daily_time,
    todayStatus: today ? today.status : minutes < parseTime(s.channel_daily_time) ? 'scheduled' : 'not posted',
    todayError: today?.error || null,
    botUsername: await getBotUsername().catch(() => null),
  };
}
