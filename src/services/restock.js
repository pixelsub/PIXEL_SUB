// Restock announcements: DM every (non-banned) user when a supplier product
// comes back in stock. Triggered by supplier syncs (see suppliers/index.js),
// which run on the Hangout restock webhook and on the periodic worker, so it
// covers every supplier and product. The owner's own brand bots tell their own
// customers too, at the brand's price; resellers' bots are left alone.
import prisma from '../db.js';
import logger from '../logger.js';
import { money, num, escapeHtml, sleep } from '../utils.js';
import { emojiHtml, productButton } from '../emoji.js';
import { getSetting } from './settings.js';
import { bot } from '../bot/instance.js';
import { running } from '../reseller/registry.js';
import { applyTenantPricing, hiddenProductIds } from '../reseller/context.js';

// A product flapping 0 <-> 1 must not spam everyone: one message per product
// per cooldown window.
const COOLDOWN_MS = 30 * 60 * 1000;
const lastAnnounced = new Map(); // productId -> ts

let sending = Promise.resolve();

export function announceRestocks(productIds) {
  const now = Date.now();
  const ids = [...new Set(productIds)].filter((id) => now - (lastAnnounced.get(id) || 0) > COOLDOWN_MS);
  if (!ids.length) return;
  ids.forEach((id) => lastAnnounced.set(id, now));
  // Serialise so two quick syncs never interleave their broadcasts.
  sending = sending.then(() => send(ids)).catch((e) => logger.error({ err: e.message }, 'restock broadcast failed'));
}

async function send(ids) {
  if (!bot) return;
  if ((await getSetting('user_restock_enabled')) !== 'true') return;
  const products = await prisma.product.findMany({ where: { id: { in: ids }, isActive: true } });
  // Re-check: only products still buyable right now.
  const live = products.filter((p) => num(p.supplierStock) > 0);
  if (!live.length) return;

  for (const p of live) {
    await broadcastStock(p, (price) =>
      `🔔 <b>Restock Alert!</b>\n\n` +
      `${emojiHtml(p.emoji)} <b>${escapeHtml(p.name)}</b> is back in stock!\n` +
      `💵 Price: <b>${price}</b> each\n` +
      `📦 Available now: <b>${p.supplierStock}</b>\n\n` +
      `Tap below to grab yours before it's gone.`);
  }
}

/**
 * DM a stock message with a Buy button: the main bot to every user, and each
 * running own-brand bot to its own customers. `message(price)` builds the
 * text, because a brand can sell the product at another price. Brands that
 * hide the product stay silent. Each bot has its own Telegram rate limit, so
 * they send side by side.
 */
export async function broadcastStock(product, message) {
  const jobs = [];
  if (bot) {
    const users = await prisma.user.findMany({ where: { isBanned: false }, select: { telegramId: true } });
    jobs.push(sendAll(bot.api, 'main', product, message(money(num(product.price))), users));
  }
  for (const { bot: brandBot, tenant } of running.values()) {
    if (!tenant.isOwnBrand || hiddenProductIds(tenant).has(product.id)) continue;
    const customers = await prisma.resellerCustomer.findMany({ where: { botId: tenant.id }, select: { userId: true } });
    const users = await prisma.user.findMany({
      where: { isBanned: false, id: { in: customers.map((c) => c.userId) } },
      select: { telegramId: true },
    });
    const price = money(num(applyTenantPricing(product, tenant).price));
    jobs.push(sendAll(brandBot.api, tenant.username, product, message(price), users));
  }
  await Promise.all(jobs);
}

async function sendAll(api, botName, product, text, users) {
  const kb = { inline_keyboard: [[productButton(product, 'Buy Now', `p:${product.id}`, { style: 'success' })]] };
  let sent = 0;
  for (const u of users) {
    try {
      await api.sendMessage(u.telegramId.toString(), text, { parse_mode: 'HTML', reply_markup: kb });
      sent++;
    } catch { /* blocked the bot, or never started it */ }
    await sleep(40);
  }
  logger.info({ bot: botName, product: product.name, sent, users: users.length }, 'restock announced');
}
