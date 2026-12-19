// Running reseller bots, by ResellerBot.id. Kept free of heavy imports so the
// delivery/notification code can ask "which bot talks to this customer?"
// without import cycles.
import { bot as mainBot } from '../bot/instance.js';

// botId -> { bot: grammy Bot, tenant: plain ResellerBot fields (no token/logo) }
export const running = new Map();

export function tenantFor(botId) {
  return (botId && running.get(Number(botId))?.tenant) || null;
}

// The Telegram API to use for a message tied to a reseller bot (an order
// placed there). Falls back to the shop's own bot.
export function apiFor(botId) {
  const entry = botId ? running.get(Number(botId)) : null;
  return entry ? entry.bot.api : mainBot?.api || null;
}

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Reseller-written text is plain text with easy formatting, never raw HTML:
// a stray "<" in a welcome message must not be able to break the bot.
//   **bold**   __italic__
export function formatResellerText(s) {
  return escapeHtml(String(s ?? '').replace(/\r\n?/g, '\n'))
    .replace(/\*\*([^*\n][^\n]*?)\*\*/g, '<b>$1</b>')
    .replace(/__([^_\n][^\n]*?)__/g, '<i>$1</i>');
}

const TEXT_FIELDS = ['welcomeMessage', 'shopIntro', 'supportText', 'faqText', 'paidMessage'];

// Fields of a ResellerBot row that handler code may read, with the text
// fields turned into safe Telegram HTML. The token and the logo bytes stay out
// of memory-held tenant objects.
export function toTenant(row) {
  const { tokenEnc, logoData, ...rest } = row;
  // shopName is validated to contain no < > & (it is inserted into HTML the
  // same way the shop's own name is, both escaped and unescaped).
  const t = { ...rest, hasLogo: Boolean(logoData) };
  for (const f of TEXT_FIELDS) t[f] = formatResellerText(rest[f]);
  return t;
}
