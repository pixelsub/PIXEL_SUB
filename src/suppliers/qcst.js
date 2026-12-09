// Connector for the QCST Partner API (https://api.qcst.tech/docs).
//   Auth: X-API-Key header. Responses: { success, data }. Errors: RFC-7807
//   style { error_code, detail, request_id, retryable }.
//   GET  /v1/products            catalog (data[])
//   GET  /v1/wallets             { vnd_available, usdt_available }
//   POST /v1/orders              { client_order_id, product_id, quantity, currency? } + Idempotency-Key
//   GET  /v1/orders/{id}         status + delivery
//
// Two wallets: VND (default, integer prices in `price`) and USDT (decimal
// strings in `price_usdt`). The supplier's currency in the dashboard picks the
// wallet: VND → VND, anything else (USD/USDT) → USDT, with USDT treated as USD.
//
// Orders are asynchronous: creation returns PENDING/PROCESSING and delivery
// appears on GET /v1/orders/{id} once COMPLETED. The supplier worker retries
// pending purchases; each retry re-POSTs with the same Idempotency-Key and
// body (an idempotent replay returns the original order, never a second
// charge) and then reads the order's current state.
//
// Products that need extra customer data (email input, Locket credentials,
// Muse codes, SMS rental) can't be sold through the bot and are skipped.
//
// Same interface as tokopremium.js so the rest of the shop stays unaware.

import { SupplierError } from './tokopremium.js';

const TIMEOUT_MS = 25_000;

async function request(supplier, method, path, { body, idempotencyKey } = {}) {
  const headers = { 'X-API-Key': supplier.apiKey, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

  let res;
  try {
    res = await fetch(supplier.baseUrl.replace(/\/+$/, '') + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new SupplierError(`Network error: ${e.message}`, { code: 'network_error', definite: false });
  }

  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 500) }; }

  if (!res.ok) {
    const detail = data?.detail;
    const message = (typeof detail === 'string' && detail) || data?.title ||
      (Array.isArray(detail) ? detail.map((d) => d?.msg).filter(Boolean).join('; ') : '') ||
      `Supplier returned HTTP ${res.status}`;
    throw new SupplierError(String(message).slice(0, 300), {
      status: res.status,
      code: data?.error_code || (res.status === 429 ? 'rate_limited' : `http_${res.status}`),
      requestId: data?.request_id || res.headers.get('x-request-id'),
      retryAfter: Number(res.headers.get('retry-after')) || null,
      // 5xx other than 503: the order may or may not exist. Re-POSTing with the
      // same Idempotency-Key and body is safe either way.
      definite: !(res.status >= 500 && res.status !== 503),
      data,
    });
  }
  return data;
}

const num = (v) => {
  const n = Number(v);
  return v === null || v === undefined || v === '' || typeof v === 'boolean' || !Number.isFinite(n) ? null : n;
};
const firstNum = (...vals) => {
  for (const v of vals) { const n = num(v); if (n != null) return n; }
  return null;
};

// VND wallet only when the supplier is set up in VND; otherwise USDT.
const usesVnd = (supplier) => String(supplier?.currency || '').trim().toUpperCase() === 'VND';

// ---------------- normalizers ----------------

const SOLD_OUT = /out|unavail|sold|disabled|inactive|paused|hidden|closed/i;
// Shown as "in stock" when the supplier doesn't publish a count.
const UNCOUNTED_STOCK = 999;

export function normalizeProducts(data, supplier) {
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
  const vnd = usesVnd(supplier);
  const out = [];
  for (const p of list) {
    if (!p || typeof p !== 'object' || p.id == null) continue;
    // Needs customer data the bot can't collect.
    if (p.requires_customer_input || p.requires_locket_credentials || p.muse_buff || p.sms_rental) continue;
    const price = vnd ? num(p.price) : num(p.price_usdt);
    if (price == null || price <= 0) continue; // no price in the chosen wallet
    let stock = num(p.stock_quantity);
    if (stock == null) stock = SOLD_OUT.test(String(p.availability || '')) ? 0 : UNCOUNTED_STOCK;
    else if (SOLD_OUT.test(String(p.availability || ''))) stock = 0;
    const fixed = num(p.fixed_quantity);
    out.push({
      variantId: String(p.id),
      name: String(p.name_en || p.name || `Product ${p.id}`).trim().slice(0, 200),
      description: String(p.description_en || p.description || '').slice(0, 2000),
      price,
      stock: Math.max(0, Math.floor(stock)),
      minQty: fixed ?? firstNum(p.min_quantity),
      maxQty: fixed ?? firstNum(p.max_quantity),
    });
  }
  return out;
}

// delivery.items may be strings or objects; delivery.message is extra info
// (e.g. instructions) that is attached to every account.
function extractAccounts(delivery) {
  if (!delivery) return [];
  if (typeof delivery === 'string') return delivery.trim() ? [delivery.trim()] : [];
  const asText = (a) => {
    if (typeof a === 'string') return a.trim();
    if (a && typeof a === 'object') {
      const v = a.content ?? a.value ?? a.account ?? a.account_data ?? a.data ?? a.credentials ?? a.text ?? a.code;
      if (typeof v === 'string') return v.trim();
      if (v && typeof v === 'object') return Object.entries(v).map(([k, x]) => `${k}: ${x}`).join(' | ');
      const flat = Object.entries(a).filter(([, x]) => typeof x === 'string' || typeof x === 'number');
      return flat.map(([k, x]) => `${k}: ${x}`).join(' | ');
    }
    return '';
  };
  const items = Array.isArray(delivery.items) ? delivery.items.map(asText).filter(Boolean) : [];
  const msg = typeof delivery.message === 'string' ? delivery.message.trim() : '';
  if (items.length) return msg ? items.map((i) => `${i}\n${msg}`) : items;
  return msg ? [msg] : [];
}

function normalizeOrder(raw, supplier, extra = {}) {
  const o = raw?.data || raw || {};
  const status = String(o.status || '').toUpperCase();
  const delivered = status === 'COMPLETED';
  const total = usesVnd(supplier)
    ? firstNum(o.total_amount)
    : firstNum(o.settlement?.total_amount, o.total_amount);
  return {
    supplierOrderId: o.id ?? null,
    // delivered | refunded | cancelled | failed | pending | processing | manual_review …
    status: delivered ? 'delivered' : status.toLowerCase(),
    delivered,
    accounts: delivered ? extractAccounts(o.delivery) : [],
    total,
    test: false,
    ...extra,
  };
}

// ---------------- public API ----------------

const balanceOf = (d, supplier) => (usesVnd(supplier) ? firstNum(d?.data?.vnd_available) : firstNum(d?.data?.usdt_available));

export async function ping(supplier) {
  const d = await request(supplier, 'GET', '/v1/wallets');
  return { ok: true, balance: balanceOf(d, supplier), wallet: usesVnd(supplier) ? 'VND' : 'USDT' };
}

export async function listProducts(supplier) {
  const raw = await request(supplier, 'GET', '/v1/products');
  return { variants: normalizeProducts(raw, supplier), raw: Array.isArray(raw?.data) ? raw.data : raw };
}

export async function getBalance(supplier) {
  return balanceOf(await request(supplier, 'GET', '/v1/wallets'), supplier);
}

export async function getOrder(supplier, id) {
  try {
    return normalizeOrder(await request(supplier, 'GET', `/v1/orders/${encodeURIComponent(id)}`), supplier);
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

export async function createOrder(supplier, { variantId, qty, idempotencyKey }) {
  // Identical on every retry (QCST requires the exact body for a replay).
  const body = { client_order_id: idempotencyKey, product_id: String(variantId), quantity: qty, customer_inputs: [], locale: 'en' };
  if (!usesVnd(supplier)) body.currency = 'USDT';
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const d = await request(supplier, 'POST', '/v1/orders', { body, idempotencyKey });
      let order = normalizeOrder(d, supplier);
      // A replay returns the order as first created; read its current state.
      if (!order.delivered && order.supplierOrderId != null) {
        const fresh = await getOrder(supplier, order.supplierOrderId).catch(() => null);
        if (fresh) order = fresh;
      }
      return order;
    } catch (e) {
      if (e.definite) throw e;
      lastErr = e;
    }
  }
  throw lastErr || new SupplierError('Supplier order could not be confirmed', { code: 'unconfirmed', definite: false });
}
