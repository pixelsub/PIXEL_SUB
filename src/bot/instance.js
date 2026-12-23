import { Bot } from 'grammy';
import config from '../config.js';
import logger from '../logger.js';
import { createPremiumEmojiTransformer, setDecorationFailureLogger } from '../emoji.js';

// Tells us which premium emoji id Telegram refused, so it can be fixed in TEXT_MAP.
setDecorationFailureLogger((info) => logger.warn(info, 'premium emoji rejected by Telegram — resent with plain emoji'));

// Create the bot only if a token is configured, so the web/admin panel can
// still boot (and be used to configure things) even without a bot token.
export const bot = config.telegram.token ? new Bot(config.telegram.token) : null;

if (bot) bot.api.config.use(createPremiumEmojiTransformer());

if (!bot) {
  logger.warn('BOT_TOKEN is not set — Telegram bot is disabled until you configure it.');
}

export function isAdminTelegramId(id) {
  return config.telegram.adminIds.includes(String(id));
}
