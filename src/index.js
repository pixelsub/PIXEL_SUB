import config from './config.js';
import logger from './logger.js';
import prisma from './db.js';
import { startServer } from './web/server.js';
import { startBot, stopBot } from './bot/index.js';
import { startAllResellerBots, stopAllResellerBots } from './reseller/bots.js';
import { startPoller, stopPoller } from './payments/poller.js';
import { startSupplierWorker, stopSupplierWorker } from './suppliers/worker.js';
import { startChannelScheduler, stopChannelScheduler } from './services/channel.js';
import { startWeeklyRewardScheduler, stopWeeklyRewardScheduler } from './services/weekly_rewards.js';
import { verifyAccountMatchesPayId } from './payments/binance.js';
import { ensureDefaults } from './services/settings.js';
import { ensureBootstrapAdmin } from './web/auth.js';

async function main() {
  logger.info({ env: config.env, publicUrl: config.publicUrl }, '🚀 Booting TeleBot Shop');

  if (config.missing.length) {
    logger.warn({ missing: config.missing }, '⚠️ Some environment variables are missing. Configure them for full functionality.');
  }

  // DB connectivity check
  try {
    await prisma.$connect();
    logger.info('✅ Database connected');
  } catch (e) {
    logger.error({ err: e.message }, '❌ Database connection failed. Check DATABASE_URL and that migrations ran.');
    process.exit(1);
  }

  // Seed defaults + bootstrap admin
  await ensureDefaults();
  await ensureBootstrapAdmin();

  // Web server + admin panel + webhook (start first so health checks pass)
  await startServer();

  // Telegram bot (long polling)
  await startBot();

  // Resellers' own bots, hosted here (Admin → Reseller Bots). Not awaited into
  // the boot path: one slow or broken reseller token must never delay startup.
  startAllResellerBots().catch((e) => logger.error({ err: e.message }, 'reseller bots failed to start'));

  // Background payment reconciliation
  startPoller();

  // Supplier catalog/stock sync + pending supplier order retries
  startSupplierWorker();

  // Telegram channel: daily Today Stock (Asia/Dhaka) + new product posts
  startChannelScheduler();

  // Weekly top-spender rewards (Fridays, Asia/Dhaka) — only acts when switched on in Admin → Rewards
  startWeeklyRewardScheduler();

  // Confirm the advertised Binance ID is the account our API keys can read.
  // Deliberately not awaited into the boot path — a slow exchange must never
  // delay the health check.
  verifyAccountMatchesPayId().catch(() => {});

  logger.info('🎉 TeleBot Shop is up and running');
}

async function shutdown(signal) {
  logger.info({ signal }, 'Shutting down…');
  try {
    stopPoller();
    stopSupplierWorker();
    stopChannelScheduler();
    stopWeeklyRewardScheduler();
    await stopAllResellerBots();
    await stopBot();
    await prisma.$disconnect();
  } catch (e) {
    logger.warn({ err: e.message }, 'error during shutdown');
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => logger.error({ reason: String(reason) }, 'unhandledRejection'));
process.on('uncaughtException', (err) => logger.error({ err: err.message }, 'uncaughtException'));

main().catch((e) => {
  logger.error({ err: e.message, stack: e.stack }, 'fatal boot error');
  process.exit(1);
});
