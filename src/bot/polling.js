import logger from '../logger.js';

// Keeps the shop's own bot polling for as long as the server runs.
//
// grammY gives up for good when Telegram answers 409 ("another getUpdates is
// running"). That happens on most deploys: the old server keeps polling for a
// few seconds while the new one starts. Without a restart the bot stays silent
// until the next deploy, while the web panel and notifications look healthy.
const MIN_WAIT_MS = 5 * 1000;
const MAX_WAIT_MS = 60 * 1000;
const HEALTHY_MS = 2 * 60 * 1000; // polled this long → next failure starts from the short wait

// Returns a stop function.
export function keepPolling(bot, { minWaitMs = MIN_WAIT_MS, maxWaitMs = MAX_WAIT_MS } = {}) {
  let stopped = false;
  let timer = null;
  let attempt = 0;

  const run = async () => {
    const startedAt = Date.now();
    try {
      await bot.start({
        // Skip the backlog on boot only. On a restart it holds messages
        // customers sent while we were waiting, and those need an answer.
        drop_pending_updates: attempt === 0,
        onStart: (info) => logger.info({ username: info.username, attempt }, '🤖 Telegram bot started (long polling)'),
      });
      return; // stopped on purpose
    } catch (e) {
      if (stopped) return;
      if (Date.now() - startedAt > HEALTHY_MS) attempt = 0;
      const waitMs = Math.min(minWaitMs * 2 ** Math.min(attempt, 10), maxWaitMs);
      attempt += 1;
      logger.warn({ err: e.message, attempt, waitMs }, 'main bot stopped polling — restarting');
      timer = setTimeout(run, waitMs);
    }
  };
  run();

  return async () => {
    stopped = true;
    clearTimeout(timer);
    await bot.stop();
  };
}
