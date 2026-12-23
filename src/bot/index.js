import { bot } from './instance.js';
import logger from '../logger.js';
import { userMiddleware } from './middleware.js';
import { registerHandlers } from './handlers.js';
import { registerAdminHandlers } from './admin.js';
import { registerWalletHandlers } from './wallet.js';
import { registerResellerHandlers } from './reseller.js';
import { registerStoreHandlers } from './store.js';
import { keepPolling } from './polling.js';
import { syncCustomerCommands } from '../services/referrals.js';

let stopPolling = null;

export async function startBot() {
  if (!bot) {
    logger.warn('Bot disabled (no BOT_TOKEN). Skipping bot startup.');
    return null;
  }

  bot.use(userMiddleware);
  // Admin handlers first so in-bot admin input flows take priority over the
  // customer text fallback.
  registerAdminHandlers(bot);
  registerWalletHandlers(bot);
  registerResellerHandlers(bot);
  registerStoreHandlers(bot); // before registerHandlers: it reads the pasted bot token
  registerHandlers(bot);

  // Global error boundary so one bad update never crashes the bot.
  bot.catch((err) => {
    logger.error({ err: err.error?.message || err.message, update: err.ctx?.update?.update_id }, 'bot error');
  });

  // Set the command menu shown in the Telegram UI (default: customers).
  // /invite is listed only while the referral program is switched on.
  await syncCustomerCommands();

  // Admin-scoped command menu (only visible to configured admins).
  const { adminIds } = (await import('../config.js')).default.telegram;
  for (const id of adminIds) {
    await bot.api
      .setMyCommands(
        [
          { command: 'admin', description: '🛠️ Admin panel' },
          { command: 'start', description: 'Admin panel' },
          { command: 'shop', description: 'Preview shop' },
        ],
        { scope: { type: 'chat', chat_id: Number(id) } }
      )
      .catch(() => {});
  }

  // Long polling — no public webhook needed for Telegram itself.
  stopPolling = keepPolling(bot);

  return bot;
}

export async function stopBot() {
  if (stopPolling) await stopPolling();
}
