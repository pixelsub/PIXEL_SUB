// "Which reseller bot are we serving right now?"
//
// Every update handled by a reseller's bot runs inside tenantStore.run(), so
// deep code (settings, product prices, order creation) can ask currentTenant()
// without threading a parameter through every function. Code running outside
// a reseller bot (the shop's own bot, webhooks, the admin panel) sees null and
// behaves exactly as before.
import { AsyncLocalStorage } from 'node:async_hooks';
import config from '../config.js';

export const tenantStore = new AsyncLocalStorage();

// The ResellerBot row (plain object) for the current update, or null.
export function currentTenant() {
  return tenantStore.getStore()?.tenant || null;
}

// Run fn as the given reseller bot (no-op wrapper when tenant is null).
export function runAsTenant(tenant, fn) {
  return tenant ? tenantStore.run({ tenant }, fn) : fn();
}

// Setting keys a reseller can override with their own branding.
export const BRAND_SETTING_FIELDS = {
  shop_name: 'shopName',
  welcome_message: 'welcomeMessage',
  shop_intro: 'shopIntro',
  support_text: 'supportText',
  faq_text: 'faqText',
  order_paid_message: 'paidMessage',
};

// Public URL of a reseller's logo (null when they have none). The version
// busts Telegram's link-preview cache after a new upload.
export function resellerLogoUrl(tenant) {
  if (!tenant?.hasLogo || !/^https:\/\//i.test(config.publicUrl)) return null;
  return `${config.publicUrl}/reseller-logo/${tenant.id}?v=${tenant.logoVersion || 0}`;
}

const num = (v) => Number(v || 0);
const round2 = (n) => Math.round(n * 100 + 1e-9) / 100;

// What the reseller pays the shop per unit: shop price minus the per-product
// reseller discount (the same discount Reseller API customers get).
export function resellerCost(product) {
  const pct = Math.min(100, Math.max(0, num(product.resellerDiscountPct)));
  return Math.max(0.01, round2(num(product.price) * (1 - pct / 100)));
}

// What the reseller's customer pays per unit. Never below the shop price.
export function resellerSellPrice(product, tenant) {
  if (tenant?.isOwnBrand) return brandSellPrice(product, tenant);
  const pct = Math.max(0, num(tenant?.markupPct));
  return round2(num(product.price) * (1 + pct / 100));
}

// Fixed per-product prices of an own brand: Map(productId -> price).
export function brandPriceOverrides(tenant) {
  let raw = {};
  try { raw = JSON.parse(tenant?.priceOverrides || '{}') || {}; } catch { /* treated as no overrides */ }
  return new Map(Object.entries(raw).map(([id, p]) => [Number(id), num(p)]).filter(([id, p]) => id > 0 && p > 0));
}

// Price in one of the owner's own brands: the fixed price if one is set, else
// the shop price adjusted by markupPct (may be negative). Never below the
// product's cost, so a supplier price rise can't turn an old fixed price into
// a loss on every sale.
export function brandSellPrice(product, tenant) {
  const fixed = brandPriceOverrides(tenant).get(product.id);
  const wanted = fixed ?? round2(num(product.price) * (1 + num(tenant.markupPct) / 100));
  return Math.max(0.01, round2(num(product.cost)), wanted);
}

export function hiddenProductIds(tenant) {
  return new Set(String(tenant?.hiddenProducts || '').split(',').map((s) => Number(s.trim())).filter((n) => n > 0));
}

// Re-price a product for the current reseller bot. The original shop price is
// kept on `shopPrice` and the reseller's cost on `resellerCostPrice`, so order
// creation can work out the reseller's profit. Returns the product unchanged
// outside a reseller bot.
export function applyTenantPricing(product, tenant = currentTenant()) {
  if (!product || !tenant || product.shopPrice !== undefined) return product;
  return {
    ...product,
    shopPrice: product.price,
    resellerCostPrice: resellerCost(product),
    price: resellerSellPrice(product, tenant),
  };
}

// Extra Order fields for an order created inside a reseller bot.
export function tenantOrderFields(product, quantity) {
  const tenant = currentTenant();
  if (!tenant) return {};
  // Own brand: all profit is the shop's, nothing is owed to a reseller.
  if (!product || tenant.isOwnBrand) return { resellerBotId: tenant.id, resellerProfit: 0 };
  const p = applyTenantPricing(product, tenant);
  const profit = Math.max(0, round2((num(p.price) - num(p.resellerCostPrice)) * quantity));
  return { resellerBotId: tenant.id, resellerProfit: profit };
}
