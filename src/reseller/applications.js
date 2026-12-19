// "Launch your own store": a customer applies from the main bot with their own
// BotFather token; an admin approves (the bot goes live) or rejects it.
import { InlineKeyboard } from 'grammy';
import prisma from '../db.js';
import config from '../config.js';
import logger from '../logger.js';
import { escapeHtml } from '../utils.js';
import { encryptSecret, decryptSecret } from '../services/secrets.js';
import { sendMessageSafe } from '../bot/delivery.js';
import { checkBotToken, addResellerBot, ResellerBotError } from './bots.js';
import { billingConfig } from './billing.js';

export class ApplicationError extends Error {
  constructor(message, code = 'bad_request') { super(message); this.code = code; }
}

// What the applicant already has: a store, or an application waiting.
export async function applicantState(telegramId) {
  const tg = BigInt(telegramId);
  const [store, pending] = await Promise.all([
    prisma.resellerBot.findFirst({ where: { ownerTelegramId: tg }, orderBy: { id: 'asc' } }),
    prisma.resellerApplication.findFirst({ where: { telegramId: tg, status: 'PENDING' } }),
  ]);
  return { store, pending };
}

export const adminApplicationKeyboard = (id) => new InlineKeyboard()
  .text('✅ Approve', `rapp:ok:${id}`).text('❌ Reject', `rapp:no:${id}`);

export async function submitApplication({ telegramId, name = '', username = '', token }) {
  const { store, pending } = await applicantState(telegramId);
  if (store) throw new ApplicationError(`You already have a store: @${store.username}. Send /panel there to manage it.`);
  if (pending) throw new ApplicationError(`Your application for @${pending.botUsername} is already being reviewed. You will get a message here soon.`);

  let me;
  try { me = await checkBotToken(token); }
  catch (e) { if (e instanceof ResellerBotError) throw new ApplicationError(e.message); throw e; }
  if (await prisma.resellerApplication.findFirst({ where: { botTgId: BigInt(me.id), status: 'PENDING' } })) {
    throw new ApplicationError(`@${me.username} already has an application waiting.`);
  }

  const app = await prisma.resellerApplication.create({
    data: {
      telegramId: BigInt(telegramId),
      name: String(name || '').slice(0, 100),
      tokenEnc: encryptSecret(String(token).trim()),
      botTgId: BigInt(me.id),
      botUsername: me.username,
    },
  });
  logger.info({ appId: app.id, telegramId: String(telegramId), bot: me.username }, 'store application received');

  const who = `${escapeHtml(name || 'Customer')}${username ? ` (@${escapeHtml(username)})` : ''} · <code>${telegramId}</code>`;
  const text =
    `🚀 <b>New store application</b>\n\n` +
    `👤 ${who}\n🤖 Bot: @${escapeHtml(me.username)}\n\n` +
    `Approve to start their bot on your server. You can also do this in the admin panel → Reseller Bots.`;
  for (const id of config.telegram.adminIds) {
    await sendMessageSafe(id, text, { reply_markup: adminApplicationKeyboard(app.id) });
  }
  return app;
}

// action: 'approve' | 'reject'. Safe against double clicks: only a PENDING
// row can be processed, and only once.
export async function processApplication(id, action, { note = '' } = {}) {
  id = Number(id);
  if (!['approve', 'reject'].includes(action)) throw new ApplicationError('Unknown action');
  const app = await prisma.resellerApplication.findUnique({ where: { id } });
  if (!app) throw new ApplicationError('Application not found', 'not_found');
  if (app.status !== 'PENDING') throw new ApplicationError(`This application was already ${app.status.toLowerCase()}.`, 'done');

  const claimed = await prisma.resellerApplication.updateMany({
    where: { id, status: 'PENDING' },
    data: { status: action === 'approve' ? 'APPROVED' : 'REJECTED', processedAt: new Date(), note: String(note || '').slice(0, 300) || null },
  });
  if (claimed.count !== 1) throw new ApplicationError('This application was just processed.', 'done');

  if (action === 'reject') {
    await sendMessageSafe(app.telegramId,
      `😔 <b>Your store application for @${escapeHtml(app.botUsername)} was not approved.</b>` +
      (note ? `\n\nReason: ${escapeHtml(note)}` : '') +
      `\n\nQuestions? Tap Support in the menu.`);
    return { status: 'REJECTED', botUsername: app.botUsername };
  }

  let res;
  try {
    res = await addResellerBot({ token: decryptSecret(app.tokenEnc), ownerTelegramId: String(app.telegramId), ownerName: app.name });
  } catch (e) {
    // Put it back so it can be tried again (or rejected).
    await prisma.resellerApplication.update({ where: { id }, data: { status: 'PENDING', processedAt: null, note: e.message.slice(0, 300) } });
    if (e instanceof ResellerBotError) throw new ApplicationError(`Could not start @${app.botUsername}: ${e.message}`);
    throw e;
  }
  await prisma.resellerApplication.update({ where: { id }, data: { resellerBotId: res.id } });

  const { fee, freeDays } = await billingConfig();
  await sendMessageSafe(app.telegramId,
    `🎉 <b>Your store is approved!</b>\n\n` +
    `Your bot @${escapeHtml(res.username)} is now live and selling our products.\n\n` +
    `<b>Next steps</b>\n` +
    `1️⃣ Open @${escapeHtml(res.username)} and press <b>Start</b>\n` +
    `2️⃣ Send /panel there to open your store panel\n` +
    `3️⃣ Set your shop name, logo, contact links and prices\n\n` +
    `🎁 First <b>${freeDays} days free</b>, then <b>$${fee} per month</b>.`,
    { reply_markup: new InlineKeyboard().url(`🤖 Open @${res.username}`, `https://t.me/${res.username}`) });
  return { status: 'APPROVED', botUsername: res.username, resellerBotId: res.id, started: res.started };
}

export async function listPendingApplications() {
  const rows = await prisma.resellerApplication.findMany({ where: { status: 'PENDING' }, orderBy: { createdAt: 'asc' } });
  return rows.map((a) => ({
    id: a.id, telegramId: a.telegramId.toString(), name: a.name, botUsername: a.botUsername, note: a.note, createdAt: a.createdAt,
  }));
}
