// Connector for the AI Toolify reseller API (REST · JSON · Bearer).
// Docs: https://bot.aitoolifystudio.io/docs
//   GET  /balance /products /order/{ref}
//   POST /order  { product_id, quantity, idempotency_key }
// Prices are USDT (treated as USD). Accounts come back in the order response.
//
// Only products handed over at once are imported: ones that need the buyer's
// email or account (requires_email / requires_account) are delivered by hand,
// and the shop has no step that asks the customer for those.
//
// Same interface as tokopremium.js so the rest of the shop stays unaware.

import { SupplierError } from './tokopremium.js';

const TIMEOUT_MS = 25_000;
const MAX_QTY = 1000; // per order, from the docs

async function request(supplier, method, path, { body } = {}) {
  const headers = { Authorization: `Bearer ${supplier.apiKey}`, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res, text;
  try {
    res = await fetch(supplier.baseUrl.replace(/\/+$/, '') + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await res.text();
  } catch (e) {
    throw new SupplierError(`Network error: ${e.message}`, { code: 'network_error', definite: false });
  }

  let data = null;
  try { data = JSON.parse(text); } catch { /* handled below */ }
  if (res.ok && data && data.success !== false) return data;

  const code = data?.error_code;
  throw new SupplierError(String(data?.error || data?.message || `Supplier returned HTTP ${res.status}`).slice(0, 300), {
    status: res.status,
    // The shop retries on this exact code.
    code: res.status === 429 ? 'rate_limited' : code || `http_${res.status}`,
    retryAfter: Number(res.headers.get('retry-after')) || null,
    // "Nothing is charged on any 4xx", nor when the API is switched off.
    // Anything else (5xx, a proxy's page, a broken reply) proves nothing.
    definite: (res.status >= 400 && res.status < 500 && res.status !== 408) || code === 'API_DISABLED',
    data,
  });
}

const num = (v) => {
  const n = Number(v);
  return v === null || v === undefined || v === '' || !Number.isFinite(n) ? null : n;
};

export function normalizeProducts(data) {
  const out = [];
  for (const p of data?.products || []) {
    if (!p || p.id == null || p.requires_email || p.requires_account) continue;
    const price = num(p.your_cost) ?? num(p.price_usdt); // your_cost is what we are charged
    if (price == null) continue;
    const stock = p.is_unlimited ? MAX_QTY : num(p.stock) ?? num(p.stock_quantity) ?? 0;
    out.push({
      variantId: String(p.id),
      name: String(p.name || `Product ${p.id}`).slice(0, 200),
      description: String(p.description || '').slice(0, 2000),
      price,
      stock: Math.max(0, Math.floor(stock)),
      minQty: null,
      maxQty: MAX_QTY,
    });
  }
  return out;
}

function normalizeOrder(d, extra = {}) {
  const o = d?.order || d || {};
  const status = String(o.status || '').toLowerCase();
  return {
    supplierOrderId: o.order_ref ?? o.order_id ?? null,
    status: status === 'completed' ? 'delivered' : status,
    delivered: status === 'completed',
    accounts: Array.isArray(o.delivered) ? o.delivered.filter((a) => typeof a === 'string' && a.trim()) : [],
    total: num(o.amount_charged),
    test: false,
    ...extra,
  };
}

// ---------------- public API ----------------

export async function ping(supplier) {
  return { ok: true, balance: await getBalance(supplier) };
}

export async function listProducts(supplier) {
  const raw = await request(supplier, 'GET', '/products');
  // A reply without a list must not read as "everything is sold out".
  if (!Array.isArray(raw.products)) throw new SupplierError('Supplier sent no product list', { code: 'bad_response' });
  return { variants: normalizeProducts(raw), raw };
}

export async function getBalance(supplier) {
  return num((await request(supplier, 'GET', '/balance')).balance);
}

export async function getOrder(supplier, ref) {
  try {
    return normalizeOrder(await request(supplier, 'GET', `/order/${encodeURIComponent(ref)}`));
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

// Buy. The same idempotency_key always returns the same order and charges
// nothing more, so an unknown outcome is simply sent again.
export async function createOrder(supplier, { variantId, qty, idempotencyKey }) {
  const body = { product_id: Number(variantId), quantity: qty, idempotency_key: idempotencyKey };
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const d = await request(supplier, 'POST', '/order', { body });
      const order = normalizeOrder(d, { balance: num(d.balance_remaining), replayed: Boolean(d.replayed) });
      // A replay may leave the accounts out; the order itself has them.
      if (order.accounts.length < qty && order.supplierOrderId != null) {
        const fresh = await getOrder(supplier, order.supplierOrderId).catch(() => null);
        if (fresh) return { ...fresh, total: fresh.total ?? order.total, balance: order.balance, replayed: order.replayed };
      }
      return order;
    } catch (e) {
      if (e.definite) throw e;
      lastErr = e;
    }
  }
  throw lastErr;
}
