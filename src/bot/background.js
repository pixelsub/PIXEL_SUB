import logger from '../logger.js';

// Creating an EPS payment can take a minute when the gateway is slow. A bot
// handles one update at a time, so waiting for it inside a handler would
// freeze the bot for every customer. This runs it on the side instead, one at
// a time per customer: repeated taps must not pile more load on a slow gateway.
const busy = new Set();

export async function runEpsInBackground(ctx, task) {
  const key = `${ctx.me.id}:${ctx.from.id}`;
  if (busy.has(key)) {
    const text = 'Your payment link is still being created. Please wait a moment…';
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text, show_alert: true }).catch(() => {});
    else await ctx.reply(`⏳ ${text}`).catch(() => {});
    return;
  }
  busy.add(key);
  Promise.resolve()
    .then(task)
    .catch((e) => logger.error({ err: e.message }, 'EPS checkout failed'))
    .finally(() => busy.delete(key));
}
