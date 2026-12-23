// Validation of a hosted bot's branding. Shared by the reseller panel and the
// admin's Brands page.
export class BrandingError extends Error {}

export const clean = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);

function cleanUrl(v, label) {
  const s = clean(v, 300);
  if (!s) return '';
  if (!/^https:\/\/[^\s<>"]+$/i.test(s)) throw new BrandingError(`${label} must be a link starting with https://`);
  return s;
}

const TEXT_MAX = { welcomeMessage: 1500, shopIntro: 800, supportText: 1500, faqText: 3000, paidMessage: 800, extraContact: 200 };

// Turn a form body into ResellerBot fields. Only fields that were sent are changed.
export function parseBranding(b) {
  const has = (k) => b[k] !== undefined;
  const data = {};
  if (has('shopName')) {
    data.shopName = clean(b.shopName, 60);
    if (/[<>&]/.test(data.shopName)) throw new BrandingError('Shop name cannot contain < > or &');
  }
  if (has('supportUsername')) {
    data.supportUsername = clean(b.supportUsername, 40).replace(/^@/, '').replace(/^https?:\/\/t\.me\//i, '');
    if (data.supportUsername && !/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(data.supportUsername)) throw new BrandingError('Support username should look like @yourname');
  }
  for (const [k, max] of Object.entries(TEXT_MAX)) if (has(k)) data[k] = clean(b[k], max);
  if (has('premiumEmoji')) data.premiumEmoji = b.premiumEmoji === true;
  if (has('channelUrl')) data.channelUrl = cleanUrl(b.channelUrl, 'Channel link');
  if (has('websiteUrl')) data.websiteUrl = cleanUrl(b.websiteUrl, 'Website link');
  return data;
}

// Logo: a data URL (png / jpeg / webp, up to 500 KB).
const LOGO_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
export function parseLogo(dataUrl) {
  const m = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m || !LOGO_TYPES.has(m[1])) throw new BrandingError('Upload a PNG, JPG or WEBP image');
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.length < 100) throw new BrandingError('That image looks empty');
  if (bytes.length > 500 * 1024) throw new BrandingError('Image is too large (max 500 KB)');
  return { logoData: m[2], logoMime: m[1] };
}
