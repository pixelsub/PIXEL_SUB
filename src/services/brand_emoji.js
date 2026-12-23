// Match products and product groups to the premium emoji of the brand in their
// name (ChatGPT, CapCut, ElevenLabs …). The list of brands is in src/emoji.js.
import prisma from '../db.js';
import { bot } from '../bot/instance.js';
import { brandEmoji, emojiHtml, emojiPlain, encodeEmoji, parseEmoji } from '../emoji.js';
import { escapeHtml } from '../utils.js';

const verified = new Set();

// Telegram returns only the ids that exist. A dead id must never be saved: it
// makes Telegram refuse every message that shows the product.
async function verify(ids) {
  const unknown = [...new Set(ids)].filter((id) => !verified.has(id));
  for (let i = 0; i < unknown.length; i += 200) {
    const stickers = await bot.api.getCustomEmojiStickers(unknown.slice(i, i + 200));
    for (const s of stickers) verified.add(s.custom_emoji_id);
  }
}

// Everything on sale, with the emoji its name asks for (next = null: no brand
// in the name, or Telegram doesn't know that emoji).
export async function listEmojiMatches() {
  if (!bot) throw new Error('BOT_TOKEN is not set.');
  const [products, groups] = await Promise.all([
    prisma.product.findMany({
      where: { isActive: true, OR: [{ supplierId: null }, { supplierSelected: true }] },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: { id: true, name: true, emoji: true },
    }),
    prisma.category.findMany({ orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: { id: true, name: true, emoji: true } }),
  ]);
  const items = [
    ...groups.map((g) => ({ key: `g${g.id}`, isGroup: true, ...g })),
    ...products.map((p) => ({ key: `p${p.id}`, isGroup: false, ...p })),
  ].map((it) => ({ ...it, next: brandEmoji(it.name) }));
  await verify(items.filter((it) => it.next).map((it) => parseEmoji(it.next).id));
  return items.map((it) => {
    const next = it.next && verified.has(parseEmoji(it.next).id) ? it.next : null;
    const currentId = parseEmoji(it.emoji).id;
    const state = !next ? 'no_match' : currentId === parseEmoji(next).id ? 'ok' : currentId ? 'other_premium' : 'plain';
    return { ...it, next, state };
  });
}

export const matchOut = (it) => ({
  key: it.key, name: it.name, isGroup: it.isGroup, state: it.state,
  current: emojiPlain(it.emoji), next: it.next ? emojiPlain(it.next) : null,
});

// Save the matched emoji for the chosen keys ("p12", "g3").
export async function applyEmojiMatches(keys) {
  const chosen = new Set(keys);
  const todo = (await listEmojiMatches()).filter((it) => chosen.has(it.key) && it.next && it.state !== 'ok');
  if (todo.length) {
    await prisma.$transaction(todo.map((it) => (it.isGroup ? prisma.category : prisma.product).update({ where: { id: it.id }, data: { emoji: it.next } })));
  }
  return todo.length;
}

// "current → new" for every product, as Telegram HTML: premium emoji can only
// be looked at inside Telegram.
export async function emojiMatchMessages() {
  const lines = (await listEmojiMatches()).map((it) => {
    const name = `${it.isGroup ? '📁 ' : ''}${escapeHtml(it.name)}`;
    if (it.state === 'no_match') return `${emojiHtml(it.emoji)} ${name} — <i>no match</i>`;
    if (it.state === 'ok') return `${emojiHtml(it.emoji)} ${name} — <i>already matched</i>`;
    return `${emojiHtml(it.emoji)} → ${emojiHtml(it.next)} ${name}`;
  });
  const out = [];
  for (let i = 0; i < lines.length; i += 40) out.push(`<b>Emoji now → matched</b>\n\n${lines.slice(i, i + 40).join('\n')}`);
  return out;
}

// Emoji for a new product: the brand's premium one when the admin left the
// default, otherwise exactly what they chose.
export async function emojiForNew(name, chosen) {
  const { char, id } = parseEmoji(chosen);
  const next = brandEmoji(name);
  if (id || !next || !bot || !['', '🛍️', '🛍'].includes(char)) return encodeEmoji(char || '🛍️', id);
  try { await verify([parseEmoji(next).id]); } catch { return chosen; }
  return verified.has(parseEmoji(next).id) ? next : chosen;
}
