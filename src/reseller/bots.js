// Hosting resellers' own Telegram bots.
//
// A reseller gives us their BotFather token; we run that bot in this process
// next to the shop's own bot. It shows only this shop's products, at the
// reseller's price, under the reseller's branding. Payments go to the shop and
// the reseller earns the margin (see earnings.js).
import crypto from 'crypto';
import { Bot, InlineKeyboard, GrammyError } from 'grammy';
import prisma from '../db.js';
import config from '../config.js';
import logger from '../logger.js';
import { bot as mainBot } from '../bot/instance.js';
import { createPremiumEmojiTransformer } from '../emoji.js';
import { encryptSecret, decryptSecret } from '../services/secrets.js';
import { userMiddleware } from '../bot/middleware.js';
import { registerWalletHandlers } from '../bot/wallet.js';
import { registerHandlers } from '../bot/handlers.js';
import { tenantStore } from './context.js';
import { running, toTenant } from './registry.js';
import { isClosedForNonPayment, initialPaidUntil, billingConfig, startBillingScheduler, stopBillingScheduler } from './billing.js';

export class ResellerBotError extends Error {
  constructor(message, code = 'bad_request') { super(message); this.code = code; }
}

const TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{30,60}$/;

// ---------------------------------------------------------------- panel login

// One-time login links for the reseller panel: token -> { botId, exp }.
// In memory on purpose: a restart simply means asking the bot for a new link.
const loginTokens = new Map();
const LOGIN_TTL_MS = 10 * 60 * 1000;

export function createPanelLoginToken(botId) {
  const token = crypto.randomBytes(24).toString('base64url');
  loginTokens.set(token, { botId, exp: Date.now() + LOGIN_TTL_MS });
  for (const [k, v] of loginTokens) if (v.exp < Date.now()) loginTokens.delete(k);
  return token;
}

// Single use: a link that was opened once can't be reused.
export function consumePanelLoginToken(token) {
  const v = loginTokens.get(String(token || ''));
  loginTokens.delete(String(token || ''));
  return v && v.exp > Date.now() ? v.botId : null;
}

export function panelUrl(token) {
  return `${config.publicUrl}/reseller${token ? `#login=${token}` : ''}`;
}

// ---------------------------------------------------------------- running bots

// Remember who uses which reseller bot (their customer list). Throttled so a
// busy customer costs one write per 10 minutes, not one per tap.
const seen = new Map();
async function trackCustomer(botId, userId) {
  const key = `${botId}:${userId}`;
  if (Date.now() - (seen.get(key) || 0) < 10 * 60 * 1000) return;
  seen.set(key, Date.now());
  await prisma.resellerCustomer.upsert({
    where: { botId_userId: { botId, userId } },
    update: { lastSeenAt: new Date() },
    create: { botId, userId },
  }).catch((e) => logger.warn({ err: e.message, botId }, 'reseller customer track failed'));
}

async function setStatus(id, status, lastError = null) {
  await prisma.resellerBot.update({ where: { id }, data: { status, lastError } }).catch(() => {});
}

function describe(e) {
  if (e instanceof GrammyError && e.error_code === 401) return 'Telegram rejected the token (revoked or changed in BotFather). Ask the reseller for the new token.';
  if (e instanceof GrammyError && e.error_code === 409) return 'This bot is already running somewhere else (another server is using the same token).';
  return String(e?.description || e?.message || e).slice(0, 300);
}

async function onBotDied(row, e) {
  const msg = describe(e);
  running.delete(row.id);
  await setStatus(row.id, 'error', msg);
  logger.error({ botId: row.id, username: row.username, err: msg }, 'reseller bot stopped');
  const { notifyAdmins } = await import('../bot/delivery.js');
  await notifyAdmins(`⚠️ <b>${row.isOwnBrand ? 'Brand' : 'Reseller'} bot @${row.username} stopped</b>\n${msg}`).catch(() => {});
}

function buildBot(row, token) {
  const b = new Bot(token);
  const entry = { bot: b, tenant: toTenant(row) };
  b.api.config.use(createPremiumEmojiTransformer(() => entry.tenant.premiumEmoji));

  // Everything below runs "as" this reseller (branding, prices, order tagging).
  b.use((ctx, next) => tenantStore.run({ tenant: entry.tenant }, next));
  b.use(userMiddleware);
  b.use(async (ctx, next) => {
    // The shop's admins are ordinary customers in a reseller's bot.
    ctx.isAdmin = false;
    ctx.tenant = entry.tenant;
    // Own brands have no owner: they are managed in the shop's admin panel.
    const isOwner = !entry.tenant.isOwnBrand && String(ctx.from?.id) === String(entry.tenant.ownerTelegramId);
    ctx.isResellerOwner = isOwner; // owner sees an Admin Panel button in the menu
    // Monthly fee unpaid past the grace period: closed for customers. The
    // owner keeps full access so they can top up and pay in /panel.
    if (!isOwner && isClosedForNonPayment(entry.tenant)) {
      if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: 'This shop is temporarily closed.', show_alert: true }).catch(() => {});
      else await ctx.reply('⏸ This shop is temporarily closed. Please check back soon.').catch(() => {});
      return;
    }
    trackCustomer(row.id, ctx.dbUser.id);
    return next();
  });

  // /panel: the reseller (bot owner) gets a one-time login link to their panel.
  // The menu's "🛠 Admin Panel" button does the same.
  const sendPanelLink = async (ctx) => {
    if (String(ctx.from.id) !== String(entry.tenant.ownerTelegramId)) {
      return ctx.reply('This command is only for the owner of this bot.');
    }
    const url = panelUrl(createPanelLoginToken(row.id));
    await ctx.reply(
      '🛠 <b>Your admin panel</b>\n\nTap the button to open it. The link works <b>once</b> and expires in 10 minutes — tap Admin Panel in the menu (or send /panel) any time for a new one.',
      { parse_mode: 'HTML', reply_markup: new InlineKeyboard().url('🛠 Open Admin Panel', url) }
    );
  };
  if (!row.isOwnBrand) {
    b.command('panel', sendPanelLink);
    b.callbackQuery('rpanel', async (ctx) => {
      await ctx.answerCallbackQuery().catch(() => {});
      await sendPanelLink(ctx);
    });
  }

  registerWalletHandlers(b);
  registerHandlers(b);

  b.catch((err) => {
    logger.error({ botId: row.id, err: err.error?.message || err.message, update: err.ctx?.update?.update_id }, 'reseller bot error');
  });
  return { b, entry };
}

export async function startResellerBot(id, { retry = false } = {}) {
  // A fresh start (boot, admin Restart / switch on) gets the full conflict-retry budget.
  if (!retry) conflictRetries.delete(Number(id));
  await stopResellerBot(id);
  const row = await prisma.resellerBot.findUnique({ where: { id: Number(id) } });
  if (!row) throw new ResellerBotError('Reseller bot not found', 'not_found');
  if (!row.isActive) { await setStatus(row.id, 'stopped'); return { started: false }; }

  let token;
  try { token = decryptSecret(row.tokenEnc); }
  catch { await setStatus(row.id, 'error', 'Saved token could not be read (JWT_SECRET changed?). Re-enter the token.'); return { started: false }; }

  const { b, entry } = buildBot(row, token);
  try {
    await b.init(); // getMe — fails fast on a bad token
  } catch (e) {
    await setStatus(row.id, 'error', describe(e));
    return { started: false, error: describe(e) };
  }
  running.set(row.id, entry);

  await b.api.setMyCommands([
    { command: 'start', description: 'Open the shop' },
    { command: 'shop', description: 'Browse products' },
    { command: 'orders', description: 'My orders' },
    { command: 'help', description: 'Support & help' },
  ]).catch(() => {});
  if (!row.isOwnBrand) {
    await b.api.setMyCommands(
      [{ command: 'panel', description: '🛠 My reseller panel' }, { command: 'start', description: 'Open the shop' }],
      { scope: { type: 'chat', chat_id: Number(row.ownerTelegramId) } }
    ).catch(() => {});
  }

  // Before start(): a fast polling failure must be able to overwrite this.
  await setStatus(row.id, 'running');
  b.start({
    drop_pending_updates: true,
    onStart: (info) => {
      logger.info({ botId: row.id, username: info.username }, '🤝 Reseller bot started');
      // Polled fine for a while → forget earlier conflict retries.
      setTimeout(() => { if (running.get(row.id) === entry) conflictRetries.delete(row.id); }, CONFLICT_RESET_MS).unref?.();
    },
  }).catch((e) => onPollingError(row, entry, e));

  return { started: true };
}

// During a deploy the old server keeps polling for a few seconds while the new
// one starts, so Telegram answers 409 ("another getUpdates is running"). That
// is temporary: wait and try again, and only report the bot as stopped if the
// conflict lasts several minutes (then something else really uses the token).
const CONFLICT_WAIT_MS = 15 * 1000;
const CONFLICT_MAX_RETRIES = 12; // ~3 minutes
const CONFLICT_RESET_MS = 2 * 60 * 1000;
const conflictRetries = new Map(); // botId -> retries so far

export const _conflictConfig = { CONFLICT_WAIT_MS, CONFLICT_MAX_RETRIES }; // for tests

async function onPollingError(row, entry, e) {
  if (running.get(row.id) !== entry) return; // stopped or restarted on purpose
  const tries = conflictRetries.get(row.id) || 0;
  if (e instanceof GrammyError && e.error_code === 409 && tries < CONFLICT_MAX_RETRIES) {
    conflictRetries.set(row.id, tries + 1);
    logger.warn({ botId: row.id, username: row.username, attempt: tries + 1 }, 'reseller bot: token in use elsewhere (deploy overlap?) — retrying');
    setTimeout(() => {
      if (running.get(row.id) !== entry) return; // someone restarted/stopped it meanwhile
      startResellerBot(row.id, { retry: true }).catch((err) => logger.error({ botId: row.id, err: err.message }, 'reseller bot retry failed'));
    }, retryDelay()).unref?.();
    return;
  }
  conflictRetries.delete(row.id);
  await onBotDied(row, e);
}
let retryDelay = () => CONFLICT_WAIT_MS;
export function _setRetryDelayForTests(fn) { retryDelay = fn; }

export async function stopResellerBot(id) {
  const entry = running.get(Number(id));
  if (!entry) return;
  running.delete(Number(id));
  try { await entry.bot.stop(); } catch { /* already stopped */ }
}

// Pick up branding / price edits without restarting the bot.
export async function refreshResellerBot(id) {
  const entry = running.get(Number(id));
  if (!entry) return;
  const row = await prisma.resellerBot.findUnique({ where: { id: Number(id) } });
  if (row) entry.tenant = toTenant(row);
}

export async function startAllResellerBots() {
  if (!mainBot) return;
  startBillingScheduler();
  const rows = await prisma.resellerBot.findMany({ where: { isActive: true }, select: { id: true } });
  for (const r of rows) {
    await startResellerBot(r.id).catch((e) => logger.error({ botId: r.id, err: e.message }, 'reseller bot start failed'));
  }
  if (rows.length) logger.info({ count: rows.length }, 'Reseller bots started');
}

export async function stopAllResellerBots() {
  stopBillingScheduler();
  await Promise.all([...running.keys()].map((id) => stopResellerBot(id)));
}

// Message the reseller (bot owner) through their own bot.
export async function notifyResellerOwner(botId, text) {
  const entry = running.get(Number(botId));
  if (!entry) return false;
  await entry.bot.api.sendMessage(String(entry.tenant.ownerTelegramId), text, { parse_mode: 'HTML' });
  return true;
}

// ---------------------------------------------------------------- admin actions

// Is this a working bot token we can host? Returns getMe() of the bot.
export async function checkBotToken(token) {
  token = String(token || '').trim();
  if (!TOKEN_RE.test(token)) throw new ResellerBotError('That does not look like a bot token (it looks like 123456789:AAH…).');
  let me;
  try { me = await new Bot(token).api.getMe(); }
  catch (e) { throw new ResellerBotError(describe(e)); }
  let mainId = null;
  try { mainId = mainBot ? mainBot.botInfo.id : null; } // throws until the main bot is initialised
  catch { mainId = mainBot ? (await mainBot.api.getMe().catch(() => null))?.id : null; }
  if (mainId && String(me.id) === String(mainId)) {
    throw new ResellerBotError("That is the shop's own bot token. Use the reseller's bot token.");
  }
  if (await prisma.resellerBot.findUnique({ where: { botTgId: BigInt(me.id) } })) {
    throw new ResellerBotError(`@${me.username} is already added.`);
  }
  return me;
}

export async function addResellerBot({ token, ownerTelegramId, ownerName = '' }) {
  token = String(token || '').trim();
  const owner = String(ownerTelegramId || '').trim();
  if (!/^\d{4,15}$/.test(owner)) throw new ResellerBotError("Enter the reseller's numeric Telegram ID (they can get it from @userinfobot).");
  const me = await checkBotToken(token);

  const row = await prisma.resellerBot.create({
    data: {
      tokenEnc: encryptSecret(token),
      botTgId: BigInt(me.id),
      username: me.username,
      ownerTelegramId: BigInt(owner),
      ownerName: String(ownerName || '').slice(0, 100),
      paidUntil: await initialPaidUntil(),
    },
  });
  const res = await startResellerBot(row.id);
  if (res.started) {
    const { fee, freeDays } = await billingConfig();
    await notifyResellerOwner(row.id,
      `🎉 <b>Your shop bot is live!</b>\n\n@${me.username} is now selling. Send /panel here to open your reseller panel — set your shop name, logo, contact links and prices there.\n\n` +
      `🎁 The first <b>${freeDays} days are free</b>. After that it is <b>$${fee} per month</b>, taken automatically from your profit balance.`
    ).catch(() => { /* owner hasn't started the bot yet */ });
  }
  return { id: row.id, username: me.username, ...res };
}

// Texts a new brand starts with, so it never shows the main shop's own
// support / FAQ text (which can name the main shop). Editable in admin → Brands.
const BRAND_DEFAULT_TEXTS = {
  welcomeMessage: '👋 **Welcome to {shop_name}!**\n\nBrowse our digital products below. Instant delivery and 24/7 support.',
  shopIntro: '🛒 **Shop — Choose a Product**\n\nTap a product to see details and pick your quantity. 👇',
  supportText: '💬 **Support**\n\nNeed help with an order or have a question? Message our support team.',
  faqText: 'ℹ️ **FAQ**\n\n**How does delivery work?**\nAfter your payment is confirmed, your product is delivered here automatically.\n\n**Need help?**\nTap Support in the menu.',
  paidMessage: '✅ **Payment confirmed!**\n\nThank you for your purchase. Your items are below. 👇',
};

// Add one of the shop owner's own brands: a bot that sells the same products
// and stock under another name, with its own prices.
export async function addBrandBot({ token, branding = {} }) {
  token = String(token || '').trim();
  const me = await checkBotToken(token);
  const row = await prisma.resellerBot.create({
    data: {
      ...BRAND_DEFAULT_TEXTS,
      ...branding,
      shopName: branding.shopName || String(me.first_name || me.username).replace(/[<>&]/g, '').slice(0, 60),
      tokenEnc: encryptSecret(token),
      botTgId: BigInt(me.id),
      username: me.username,
      ownerTelegramId: 0n,
      isOwnBrand: true,
    },
  });
  const res = await startResellerBot(row.id);
  return { id: row.id, username: me.username, ...res };
}

export async function updateResellerToken(id, token) {
  token = String(token || '').trim();
  if (!TOKEN_RE.test(token)) throw new ResellerBotError('That does not look like a bot token.');
  const row = await prisma.resellerBot.findUnique({ where: { id: Number(id) } });
  if (!row) throw new ResellerBotError('Reseller bot not found', 'not_found');
  let me;
  try { me = await new Bot(token).api.getMe(); }
  catch (e) { throw new ResellerBotError(describe(e)); }
  if (String(me.id) !== String(row.botTgId)) throw new ResellerBotError(`That token belongs to @${me.username}, not @${row.username}.`);
  await prisma.resellerBot.update({ where: { id: row.id }, data: { tokenEnc: encryptSecret(token), username: me.username } });
  return startResellerBot(row.id);
}

export async function setResellerBotActive(id, active) {
  await prisma.resellerBot.update({ where: { id: Number(id) }, data: { isActive: Boolean(active) } });
  if (active) return startResellerBot(id);
  await stopResellerBot(id);
  await setStatus(Number(id), 'stopped');
  return { started: false };
}

export async function deleteResellerBot(id) {
  const row = await prisma.resellerBot.findUnique({ where: { id: Number(id) } });
  if (!row) throw new ResellerBotError('Reseller bot not found', 'not_found');
  // Money still owed to the reseller must be settled first; switching the bot
  // off keeps everything and is always available instead.
  if (Number(row.balance) > 0) throw new ResellerBotError('This reseller still has profit balance. Pay it out (or switch the bot off instead of deleting).');
  if (await prisma.resellerWithdrawal.count({ where: { botId: row.id, status: 'PENDING' } })) {
    throw new ResellerBotError('This reseller has a pending withdrawal. Process it first.');
  }
  // A brand's sales report and its customers' wallets hang off this row.
  if (row.isOwnBrand) {
    const [orders, wallets] = await Promise.all([
      prisma.order.count({ where: { resellerBotId: row.id } }),
      prisma.resellerCustomer.count({ where: { botId: row.id, balance: { gt: 0 } } }),
    ]);
    if (orders || wallets) throw new ResellerBotError('This brand already has orders or customer balances. Switch it off instead of deleting it.');
  }
  await stopResellerBot(id);
  await prisma.resellerBot.delete({ where: { id: Number(id) } });
}

export function isRunning(id) {
  return running.has(Number(id));
}
