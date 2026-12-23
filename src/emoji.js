import { escapeHtml } from './utils.js';

// A product/category "emoji" column holds either a plain emoji ("🎨") or a
// Telegram custom (premium) emoji stored as "<fallback>|<custom_emoji_id>".
// Admins set the latter by sending a premium emoji to the bot; no migration is
// needed because it is still just a string.
const SEP = '|';

// Premium emoji used for fixed UI buttons (see InlineKeyboard#icon). The plain
// emoji is dropped from those labels, so the id must stay valid.
export const UI = {
  check: '5366053107929197717',
  dollar: '5409048419211682843',
  wallet: '5215420556089776398',
  cross: '5210952531676504517',
  star: '5262485971655468699',
  support: '5456623351042694411',
  shop: '5377660214096974712',
  bolt: '5411590687663608498',
  shield: '5373173798633752502',
  card: '5472250091332993630',
  phone: '5334922072571258707',
  lock: '5870972873450984431',
  box: '5472335930549347896',
  usdt: '6213220344614882714',
  fire: '5463154755054349837',
  qty: '5226929552319594190',
  chart: '5231200819986047254',
  robot: '5854890673353789054',
  arrow: '5888758586426789596',
  warn: '5280957715462505291',
  mail: '4970246557065544891',
  tick: '5262832270573582269',
  grad: '5375163339154399459',
  // Manual payment methods, keyed like config.manualMethods[].key
  method: { BINANCE: '5454205576512818013', BYBIT: '5888695201299437962' },
};

// Plain emoji for a premium icon id, for bots that can't show premium emoji
// (see createPremiumEmojiTransformer). Product emoji are added by parseEmoji.
const PLAIN_FOR_ICON = new Map([
  [UI.check, '✅'], [UI.dollar, '💵'], [UI.wallet, '👛'], [UI.cross, '❌'], [UI.star, '⭐'],
  [UI.support, '💬'], [UI.shop, '🛍️'], [UI.bolt, '⚡'], [UI.shield, '🛡️'], [UI.card, '💳'],
  [UI.phone, '📱'], [UI.lock, '🔐'], [UI.box, '📦'], [UI.usdt, '💵'], [UI.fire, '🔥'],
  [UI.robot, '🤖'], [UI.warn, '⚠️'], [UI.method.BINANCE, '🟡'], [UI.method.BYBIT, '🟠'],
]);

export function parseEmoji(value = '') {
  const s = String(value ?? '');
  const i = s.indexOf(SEP);
  if (i === -1) return { char: s, id: '' };
  const id = s.slice(i + 1);
  if (!/^\d+$/.test(id)) return { char: s, id: '' };
  const char = s.slice(0, i);
  if (char && !PLAIN_FOR_ICON.has(id)) PLAIN_FOR_ICON.set(id, char);
  return { char, id };
}

export function encodeEmoji(char, id) {
  return id ? `${char}${SEP}${id}` : char;
}

// Plain-text contexts (button labels, web panel, logs).
export function emojiPlain(value) {
  return parseEmoji(value).char;
}

// An inline button showing the product's own icon. A premium emoji goes in as
// icon_custom_emoji_id (so the auto-mapper can't swap in a generic UI icon for
// its fallback char, e.g. 🤖); a plain emoji stays in the label.
export function productButton(product, label, callbackData, extra = {}) {
  const { char, id } = parseEmoji(product?.emoji);
  return id
    ? { text: label, callback_data: callbackData, icon_custom_emoji_id: id, ...extra }
    : { text: `${char} ${label}`, callback_data: callbackData, ...extra };
}

// Inside an HTML-parse-mode message. Replaces escapeHtml(x.emoji).
export function emojiHtml(value) {
  const { char, id } = parseEmoji(value);
  return id ? `<tg-emoji emoji-id="${id}">${escapeHtml(char)}</tg-emoji>` : escapeHtml(char);
}

// Pull the first premium emoji out of a message, if any.
export function emojiFromMessage(message) {
  const text = message.text || message.caption || '';
  const ent = (message.entities || message.caption_entities || []).find((e) => e.type === 'custom_emoji');
  if (!ent) return null;
  return encodeEmoji(text.substr(ent.offset, ent.length) || '🛍️', ent.custom_emoji_id);
}

// ---- Brand premium emoji for products --------------------------------------
// Products whose name contains one of these words get the brand's premium icon
// (stored as "<fallback>|<id>", like any admin-chosen premium emoji).
const BRAND_EMOJI = [
  { re: /youtube/i, char: '▶️', id: '5334681713316479679' },
  { re: /chat\s?gpt|\bgpt\b|openai|\bcodex\b/i, char: '🤖', id: '5310259124817134249' },
  { re: /capcut/i, char: '🎬', id: '5364339557712020484' },
  { re: /linkedin/i, char: '💼', id: '5346024520081751155' },
  { re: /nord\s?vpn|\bnord\b/i, char: '🛡', id: '5346134750417403743' },
  { re: /gemini/i, char: '✨', id: '5321197740800120767' },
  { re: /claude|anthropic/i, char: '🧠', id: '6174520215376763867' },
  { re: /grok/i, char: '🤖', id: '5319288443153445517' },
  { re: /\bmuse\b/i, char: '✨', id: '5891219692881714411' },
  { re: /canva/i, char: '🎨', id: '5879982576671657703' },
  { re: /eleven\s?labs/i, char: '🎙', id: '5944978256632487370' },
  { re: /\bproton/i, char: '🛡', id: '5415656965130978758' },
  { re: /perplexity/i, char: '🔎', id: '5945200220542344867' },
  { re: /\bcursor\b/i, char: '💻', id: '5255763918340525490' },
  { re: /spotify/i, char: '🎵', id: '5415800674736703625' },
  { re: /netflix/i, char: '🍿', id: '5416013194013476378' },
  { re: /photoshop/i, char: '🎨', id: '5206286797033719693' },
  { re: /figma/i, char: '🎨', id: '5206378662089214861' },
  { re: /\btelegram\b/i, char: '✈️', id: '5206208353751024833' },
  { re: /\bvpn\b/i, char: '🔒', id: '5278771701662911430' }, // any other VPN
];
for (const b of BRAND_EMOJI) PLAIN_FOR_ICON.set(b.id, b.char);

// Encoded premium emoji for a product name, or null when no brand matches.
export function brandEmoji(name = '') {
  const b = BRAND_EMOJI.find((x) => x.re.test(String(name)));
  return b ? encodeEmoji(b.char, b.id) : null;
}

// ---- Automatic premium emoji in message text -------------------------------
// Plain emoji that appear in message text are swapped for their premium twin.
// Anything not listed stays as is.
const TEXT_MAP = {
  '🛍': UI.shop, '⚡': UI.bolt, '🛡': UI.shield, '💳': UI.card, '📱': UI.phone,
  '🔐': UI.lock, '📦': UI.box, '🔥': UI.fire, '💵': UI.dollar, '👛': UI.wallet,
  '✅': UI.check, '❌': UI.cross, '⭐': UI.star, '🌟': '5062223874414872610',
  '🧮': UI.qty, '📊': UI.chart, '🤖': UI.robot, '➡': UI.arrow,
  '⚠': UI.warn, '📧': UI.mail, '✔': UI.tick, '🎓': UI.grad,
  // Set chosen by the shop owner (2026-11-09). Several plain emoji share one
  // premium icon where one design fits them all (clocks, hourglasses).
  '🔔': '5258342814273513092', '🟢': '5222138207063258426', '🔴': '5411225014148014586',
  '🕐': '5440621591387980068', '🕒': '5440621591387980068', '🕓': '5440621591387980068',
  '♾': '5469745532693923461', '🆕': '5382357040008021292', '🛒': '5312361253610475399',
  '💬': '5443038326535759644', '💲': '5409048419211682843', '🧾': '5444856076954520455',
  '⬅': '5456187398977247949', '🏠': '5465226866321268133',
  '⏳': '5454415424319931791', '⌛': '5454415424319931791',
  '💰': '5224257782013769471', 'ℹ': '5215578413317758112', '📌': '5215578413317758112',
  '👋': '5440431182602842059', '👇': '5348122332432965936', '✏': '5395444784611480792',
  '🔢': '5226929552319594190', '💎': '5427168083074628963', '🔄': '5226702984204797593',
  '📋': '5408946052961170713', '⏰': '5413704112220949842', '⏱': '5413704112220949842',
  '🙏': '5285070644864628879', '😔': '5370781385885751708', '💙': '5294401079063107680',
  '🎁': '5203996991054432397', '🔗': '5271604874419647061',
  '🔑': '5420094143089111506', '🗝': '5420094143089111506',
  '♻': '5377584064326804458', '📘': '5366050848776396912', '💻': '5818813162815753343',
  '👆': '5341515693479186232', '❗': '5341515693479186232', '⛔': '5463358164705489689',
  '🗑': '5372825386591732174', '👤': '5249053508681883137', '👥': '5453957997418004470',
  '🏷': '5240228673738527951', '➕': '5397916757333654639', '📈': '5028746137645876535',
  '📉': '5246762912428603768', '📣': '5424818078833715060',
  '🗓': '5472279086657199080', '📅': '5472279086657199080',
  '🚫': '5240241223632954241', '🎉': '5208541126583136130',
};
const TEXT_RE = new RegExp(`(${Object.keys(TEXT_MAP).join('|')})\\uFE0F?`, 'gu');

// Rewrite plain emoji in an HTML-mode message. Existing <tg-emoji> tags, any
// other tag, and code/pre blocks (where custom emoji are not allowed) are left alone.
export function decorateHtml(html) {
  if (typeof html !== 'string' || !html) return html;
  let skip = 0;
  return html
    .split(/(<tg-emoji\b[^>]*>.*?<\/tg-emoji>|<[^>]+>)/gsu)
    .map((part, i) => {
      if (i % 2 === 1) {
        if (/^<(code|pre)\b/i.test(part)) skip++;
        else if (/^<\/(code|pre)>/i.test(part)) skip = Math.max(0, skip - 1);
        return part;
      }
      if (skip) return part;
      return part.replace(TEXT_RE, (m, e) => `<tg-emoji emoji-id="${TEXT_MAP[e]}">${m}</tg-emoji>`);
    })
    .join('');
}

// Inline buttons can't hold <tg-emoji>, but they can show a premium icon
// (icon_custom_emoji_id). A label that starts with a mapped emoji, e.g.
// "⬅️ Back", becomes icon + "Back". Buttons that already have an icon are
// left alone.
const BTN_RE = new RegExp(`^(${Object.keys(TEXT_MAP).join('|')})\\uFE0F?\\s*`, 'u');
export function decorateKeyboard(markup) {
  const rows = markup?.inline_keyboard;
  if (!Array.isArray(rows)) return markup;
  let changed = false;
  const inline_keyboard = rows.map((row) => (Array.isArray(row) ? row.map((b) => {
    if (!b || typeof b.text !== 'string' || b.icon_custom_emoji_id) return b;
    const m = BTN_RE.exec(b.text);
    const text = m ? b.text.slice(m[0].length).trim() : '';
    if (!m || !text) return b; // emoji-only buttons keep their emoji
    changed = true;
    return { ...b, text, icon_custom_emoji_id: TEXT_MAP[m[1]] };
  }) : row));
  return changed ? { ...markup, inline_keyboard } : markup;
}

// The opposite of decorateKeyboard: premium icons become plain emoji in the label.
export function plainKeyboard(markup) {
  const rows = markup?.inline_keyboard;
  if (!Array.isArray(rows)) return markup;
  return {
    ...markup,
    inline_keyboard: rows.map((row) => (Array.isArray(row) ? row.map((b) => {
      if (!b?.icon_custom_emoji_id) return b;
      const { icon_custom_emoji_id: id, ...rest } = b;
      const char = PLAIN_FOR_ICON.get(id);
      return char ? { ...rest, text: `${char} ${rest.text}` } : rest;
    }) : row)),
  };
}

const hasIcons = (markup) => Boolean(markup?.inline_keyboard?.some((row) => row.some((b) => b?.icon_custom_emoji_id)));

// Did Telegram keep the premium emoji we sent? true / false, or null when this
// message can't tell. Judged from the message Telegram returns: for a bot that
// may not use them, custom emoji are dropped without an error. Channels follow
// different rules, so they say nothing about the bot's private chats.
function premiumKept(sent, msg) {
  if (!msg || typeof msg !== 'object' || !msg.chat || msg.chat.type === 'channel') return null;
  if (/<tg-emoji\b/.test(String(sent.text ?? sent.caption ?? ''))) {
    return (msg.entities || msg.caption_entities || []).some((e) => e.type === 'custom_emoji');
  }
  if (hasIcons(sent.reply_markup) && !hasIcons(msg.reply_markup)) return false;
  return null;
}

let onDecorationFailure = () => {};
export function setDecorationFailureLogger(fn) { onDecorationFailure = fn; }

const sameContent = (a, b) =>
  a.text === b.text && a.caption === b.caption && a.reply_markup === b.reply_markup;

// grammY API transformer: decorate text/caption of every HTML message, and
// the leading emoji of every inline button. Decoration is cosmetic, so if
// Telegram rejects a message we actually changed (400 — e.g. a bad
// custom_emoji_id), the original is sent instead: a single bad emoji id must
// never stop a message (such as a newly generated API key) from arriving.
// A message that was broken anyway just fails a second time, as before.
//
// Telegram shows a bot's premium emoji only while the bot's OWNER has Telegram
// Premium. Without it, message text falls back to plain emoji by itself but
// button icons just vanish, so such a bot gets plain emoji in its button labels.
// Which kind of bot this is gets learned from Telegram's replies, so buying (or
// losing) Premium is picked up without a restart. Hence one transformer per bot.
export function createPremiumEmojiTransformer() {
  let premium = true; // until Telegram's reply says otherwise

  return async function premiumEmojiTransformer(prev, method, payload, signal) {
    // Text keeps its premium tags either way: harmless, and it shows us when
    // the owner gets Premium.
    const plain = !premium && payload?.reply_markup?.inline_keyboard;
    const { res, sent } = await sendDecorated(
      prev, method, plain ? { ...payload, reply_markup: plainKeyboard(payload.reply_markup) } : payload, signal, !plain
    );
    const msg = res?.ok ? res.result : null;
    const kept = payload ? premiumKept(sent, msg) : null;
    if (kept === null) return res;
    premium = kept;
    // The message that taught us went out with its icons missing: fix its buttons.
    if (!kept && !plain && hasIcons(sent.reply_markup) && msg.message_id) {
      await prev('editMessageReplyMarkup', {
        chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: plainKeyboard(payload.reply_markup),
      }, signal).catch(() => {});
    }
    return res;
  };
}

async function sendDecorated(prev, method, payload, signal, icons) {
  const decorated = decoratePayload(payload, icons);
  const res = await prev(method, decorated, signal);
  if (!payload || sameContent(decorated, payload)) return sendPlainIfRefused(prev, method, decorated, signal, res);
  if (res && res.ok === false && res.error_code === 400) {
    onDecorationFailure({ method, description: res.description, text: String(decorated.text ?? decorated.caption ?? '').slice(0, 300) });
    return sendPlainIfRefused(prev, method, payload, signal, await prev(method, payload, signal));
  }
  return { res, sent: decorated };
}

// Still refused as written, and it carries premium emoji of its own (a product's
// icon)? One dead emoji id would otherwise block the whole shop list, so try
// once more with none at all.
async function sendPlainIfRefused(prev, method, payload, signal, res) {
  const inText = (t) => typeof t === 'string' && t.includes('<tg-emoji');
  const own = hasIcons(payload?.reply_markup) || inText(payload?.text) || inText(payload?.caption);
  if (!own || res?.ok !== false || res.error_code !== 400 || /not modified/i.test(res.description || '')) return { res, sent: payload };
  const strip = (t) => t.replace(/<\/?tg-emoji\b[^>]*>/g, '');
  const plain = { ...payload, reply_markup: plainKeyboard(payload.reply_markup) };
  if (inText(plain.text)) plain.text = strip(plain.text);
  if (inText(plain.caption)) plain.caption = strip(plain.caption);
  if (!plain.reply_markup) delete plain.reply_markup;
  return { res: await prev(method, plain, signal), sent: plain };
}

function decoratePayload(payload, icons = true) {
  if (payload && payload.parse_mode === 'HTML' && !payload.entities && !payload.caption_entities) {
    if (typeof payload.text === 'string') payload = { ...payload, text: decorateHtml(payload.text) };
    if (typeof payload.caption === 'string') payload = { ...payload, caption: decorateHtml(payload.caption) };
  }
  // Telegram only shows premium button icons in private chats and groups
  // (bot owner with Premium) — not in channels, unless the bot owns a
  // Fragment username. In a channel the icon is silently dropped, so there
  // the emoji stays in the label instead. Channel ids are "@name" or
  // "-100…" (supergroups share the prefix and just keep their plain emoji).
  const chat = String(payload?.chat_id ?? '');
  const maybeChannel = chat.startsWith('@') || chat.startsWith('-100');
  if (icons && payload && payload.reply_markup?.inline_keyboard && (!maybeChannel || process.env.BOT_FRAGMENT_USERNAME === 'true')) {
    payload = { ...payload, reply_markup: decorateKeyboard(payload.reply_markup) };
  }
  return payload;
}