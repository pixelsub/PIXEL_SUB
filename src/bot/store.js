// "🚀 Launch Your Own Store" in the main customer bot: what it is, then an
// application with the customer's own BotFather token (admin approves).
import { InlineKeyboard } from 'grammy';
import logger from '../logger.js';
import { escapeHtml } from '../utils.js';
import { billingConfig } from '../reseller/billing.js';
import { MIN_WITHDRAWAL } from '../reseller/earnings.js';
import {
  applicantState, submitApplication, processApplication, ApplicationError, adminApplicationKeyboard,
} from '../reseller/applications.js';

// telegramId -> expiry: waiting for the customer to paste their bot token.
const awaitingToken = new Map();
const WAIT_MS = 15 * 60 * 1000;
const TOKEN_LIKE = /\d{5,15}:[A-Za-z0-9_-]{30,60}/;

async function send(ctx, text, keyboard) {
  const opts = { parse_mode: 'HTML', reply_markup: keyboard, link_preview_options: { is_disabled: true } };
  if (ctx.callbackQuery?.message) {
    try { await ctx.editMessageText(text, opts); return; }
    catch (e) { if (String(e.description || e.message).includes('not modified')) return; }
  }
  await ctx.reply(text, opts);
}

export async function showStore(ctx) {
  const { fee, freeDays } = await billingConfig();
  const { store, pending } = await applicantState(ctx.from.id);
  let status = '';
  const kb = new InlineKeyboard();
  if (store) {
    status = `\n\n✅ <b>You already have a store:</b> @${escapeHtml(store.username)}\nSend /panel there to manage it.`;
    kb.url(`🤖 Open @${store.username}`, `https://t.me/${store.username}`).row();
  } else if (pending) {
    status = `\n\n⏳ <b>Your application for @${escapeHtml(pending.botUsername)} is being reviewed.</b> You will get a message here soon.`;
  } else {
    kb.text('✅ Apply Now', 'store:apply').row();
  }
  kb.text('🏠 Main Menu', 'menu');

  const text =
    `🚀 <b>Launch Your Own Store</b>\n\n` +
    `Get your <b>own Telegram shop bot</b> — with your name and logo — selling our products. No hosting, no stock, no coding.\n\n` +
    `✨ <b>What you get</b>\n` +
    `• Your own bot with your shop name, logo and welcome text\n` +
    `• All our products with <b>instant automatic delivery</b>\n` +
    `• You set your prices — your profit is added on every sale\n` +
    `• Customers pay through our secure payment system\n` +
    `• Your own panel: sales, customers, branding, prices\n` +
    `• Withdraw your profit to bKash, Nagad or Binance USDT (from $${MIN_WITHDRAWAL})\n\n` +
    `💳 <b>Price</b>\n` +
    `🎁 First <b>${freeDays} days free</b>, then only <b>$${fee} per month</b> — paid from your profit.\n\n` +
    `📝 <b>How to apply</b>\n` +
    `1. Create a bot with @BotFather (/newbot)\n` +
    `2. Tap <b>Apply Now</b> and send us the bot token\n` +
    `3. We review it and your store goes live` +
    status;
  await send(ctx, text, kb);
}

async function startApply(ctx) {
  const { store, pending } = await applicantState(ctx.from.id);
  if (store || pending) return showStore(ctx);
  awaitingToken.set(String(ctx.from.id), Date.now() + WAIT_MS);
  const text =
    `🤖 <b>Send your bot token</b>\n\n` +
    `1. Open @BotFather and send <code>/newbot</code>\n` +
    `2. Choose a name and a username for your shop bot\n` +
    `3. BotFather replies with a <b>token</b> like\n<code>123456789:AAH…</code>\n` +
    `4. Copy it and <b>send it here</b> as a message\n\n` +
    `🔒 Your token is stored encrypted and is only used to run your shop bot. Don't share it with anyone else.`;
  await send(ctx, text, new InlineKeyboard().url('Open @BotFather', 'https://t.me/BotFather').row().text('✖️ Cancel', 'store:cancel'));
}

async function handleTokenText(ctx, next) {
  const key = String(ctx.from?.id);
  const until = awaitingToken.get(key);
  if (!until) return next();
  if (until < Date.now()) { awaitingToken.delete(key); return next(); }
  const text = ctx.message.text.trim();
  if (text.startsWith('/')) { awaitingToken.delete(key); return next(); }

  const m = TOKEN_LIKE.exec(text);
  if (!m) {
    await ctx.reply('That does not look like a bot token. It looks like <code>123456789:AAH…</code> — copy it from @BotFather and send it here, or tap Cancel.', {
      parse_mode: 'HTML', reply_markup: new InlineKeyboard().text('✖️ Cancel', 'store:cancel'),
    });
    return;
  }
  // The token is a secret: don't leave it in the chat.
  await ctx.deleteMessage().catch(() => {});
  const wait = await ctx.reply('⏳ Checking your bot…').catch(() => null);
  try {
    const app = await submitApplication({
      telegramId: ctx.from.id,
      name: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' '),
      username: ctx.from.username || '',
      token: m[0],
    });
    awaitingToken.delete(key);
    const done =
      `✅ <b>Application sent!</b>\n\n` +
      `Bot: @${escapeHtml(app.botUsername)}\n\n` +
      `We will review it soon and message you here when your store is live. Meanwhile, open @${escapeHtml(app.botUsername)} and press <b>Start</b> so it can message you.`;
    if (wait) await ctx.api.editMessageText(wait.chat.id, wait.message_id, done, { parse_mode: 'HTML' }).catch(() => ctx.reply(done, { parse_mode: 'HTML' }));
    else await ctx.reply(done, { parse_mode: 'HTML' });
  } catch (e) {
    const msg = e instanceof ApplicationError ? e.message : 'Something went wrong. Please try again in a minute.';
    if (!(e instanceof ApplicationError)) logger.error({ err: e.message }, 'store application failed');
    const out = `⚠️ ${escapeHtml(msg)}\n\nSend the token again, or tap Cancel.`;
    const kb = new InlineKeyboard().text('✖️ Cancel', 'store:cancel');
    if (wait) await ctx.api.editMessageText(wait.chat.id, wait.message_id, out, { parse_mode: 'HTML', reply_markup: kb }).catch(() => {});
    else await ctx.reply(out, { parse_mode: 'HTML', reply_markup: kb });
  }
}

export function registerStoreHandlers(bot) {
  bot.command('store', showStore);
  bot.callbackQuery('store', async (ctx) => { await ctx.answerCallbackQuery().catch(() => {}); await showStore(ctx); });
  bot.callbackQuery('store:apply', async (ctx) => { await ctx.answerCallbackQuery().catch(() => {}); await startApply(ctx); });
  bot.callbackQuery('store:cancel', async (ctx) => {
    awaitingToken.delete(String(ctx.from.id));
    await ctx.answerCallbackQuery({ text: 'Cancelled' }).catch(() => {});
    await showStore(ctx);
  });
  bot.on('message:text', handleTokenText);

  // Admin: approve / reject from the notification.
  bot.callbackQuery(/^rapp:(ok|no):(\d+)$/, async (ctx) => {
    if (!ctx.isAdmin) return ctx.answerCallbackQuery({ text: 'Admins only.', show_alert: true }).catch(() => {});
    const action = ctx.match[1] === 'ok' ? 'approve' : 'reject';
    const id = Number(ctx.match[2]);
    await ctx.answerCallbackQuery({ text: action === 'approve' ? 'Starting the bot…' : 'Rejecting…' }).catch(() => {});
    const original = ctx.callbackQuery.message?.text || '';
    try {
      const r = await processApplication(id, action);
      const line = r.status === 'APPROVED'
        ? `✅ Approved by ${escapeHtml(ctx.from.first_name || 'admin')} — @${escapeHtml(r.botUsername)} is ${r.started ? 'live' : 'added but not running (see Reseller Bots)'}.`
        : `❌ Rejected by ${escapeHtml(ctx.from.first_name || 'admin')}.`;
      await ctx.editMessageText(`${escapeHtml(original)}\n\n${line}`, { parse_mode: 'HTML' }).catch(() => {});
    } catch (e) {
      const msg = e instanceof ApplicationError ? e.message : 'Something went wrong.';
      if (!(e instanceof ApplicationError)) logger.error({ err: e.message, id }, 'store application processing failed');
      const keep = e instanceof ApplicationError && e.code === 'done' ? undefined : adminApplicationKeyboard(id);
      await ctx.editMessageText(`${escapeHtml(original)}\n\n⚠️ ${escapeHtml(msg)}`, { parse_mode: 'HTML', reply_markup: keep }).catch(() => {});
    }
  });
}
