import crypto from 'crypto';
import config from '../config.js';
import logger from '../logger.js';
import { getSetting } from '../services/settings.js';

// EPS — Easy Payment System (https://eps.com.bd). Bangladeshi gateway: the
// customer pays in BDT with bKash, Nagad, Rocket, cards, internet banking…
//
// Flow (EPS Merchant API Integration Guide v0.5):
//   1. POST /Auth/GetToken           → bearer token (cached until it expires)
//   2. POST /EPSEngine/InitializeEPS → RedirectURL we send the customer to
//   3. GET  /EPSEngine/CheckMerchantTransactionStatus → authoritative status
// Every call carries an x-hash header: base64(HMAC-SHA512(key = UTF-8 hash
// key, data = a per-call value)).
//
// EPS has no server-to-server callback. It redirects the customer's browser to
// our success/fail/cancel URL with the result in the query string — those
// values are never trusted; the return page and the poller both re-read the
// transaction with step 3 before anything is delivered.
//
// The shop is priced in USD (USDT). EPS charges BDT, converted at the admin's
// rate (setting `eps_bdt_rate`, default EPS_USDT_BDT_RATE or 128). The BDT
// figure is frozen on the order when the invoice is made, so a later rate
// change never affects an open payment.

const { username, password, hashKey, merchantId, storeId, apiBase, bridgeUrl, bridgeSecret } = config.eps;

// When the bridge is set, payments go through the website (see config.js).
const useBridge = Boolean(bridgeUrl && bridgeSecret);

function httpError(message, status) {
  return Object.assign(new Error(message), { status });
}

async function bridge(method, path, body) {
  const res = await fetch(`${bridgeUrl}${path}`, {
    method,
    headers: { 'x-bot-secret': bridgeSecret, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch {
    throw httpError(`EPS bridge ${path} returned non-JSON (${res.status}): ${text.slice(0, 200)}`, res.status);
  }
  if (!res.ok) throw httpError(`EPS bridge ${path} error (${res.status}): ${json.error || text.slice(0, 200)}`, res.status);
  return json;
}

export const PAID_STATUSES = new Set(['success']);

export function xHash(value) {
  return crypto.createHmac('sha512', Buffer.from(hashKey, 'utf8')).update(String(value), 'utf8').digest('base64');
}

let cachedToken = null; // { token, expiresAt }

// Origin of the merchant's registered site (from the return URL settings).
// Sent as Origin/Referer too: EPS checks requests against that domain.
function merchantOrigin() {
  const u = config.eps.returnBaseUrl || config.eps.returnUrl;
  try { return u ? new URL(u).origin : null; } catch { return null; }
}

async function call(method, path, { hashOf, body, auth = true } = {}) {
  const headers = { 'x-hash': xHash(hashOf) };
  const origin = merchantOrigin();
  if (origin) { headers.Origin = origin; headers.Referer = `${origin}/`; }
  if (body) headers['Content-Type'] = 'application/json';
  if (auth) headers.Authorization = `Bearer ${await getToken()}`;
  const res = await fetch(`${apiBase}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw httpError(`EPS ${path} returned non-JSON (${res.status}): ${text.slice(0, 200)}`, res.status);
  }
  if (!res.ok) {
    if (res.status === 401) cachedToken = null;
    throw httpError(`EPS ${path} error (${res.status}): ${json.errorMessage || json.ErrorMessage || json.title || text.slice(0, 200)}`, res.status);
  }
  return json;
}

async function getToken() {
  if (cachedToken && cachedToken.expiresAt - Date.now() > 60_000) return cachedToken.token;
  const json = await call('POST', '/Auth/GetToken', { hashOf: username, body: { userName: username, password }, auth: false });
  if (!json.token) throw new Error(`EPS GetToken failed: ${json.errorMessage || json.errorCode || 'no token'}`);
  // expireDate has no zone; fall back to 30 minutes if it can't be read.
  // EPS sends Bangladesh time without a zone; read as UTC it would look 6h
  // later than it is, and an expired token would be reused for hours.
  const raw = String(json.expireDate || '');
  const exp = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(raw) ? raw : `${raw}+06:00`);
  cachedToken = { token: json.token, expiresAt: Number.isFinite(exp) ? Math.min(exp, Date.now() + 6 * 3600_000) : Date.now() + 30 * 60_000 };
  return cachedToken.token;
}

/** Unique, all-digit merchantTransactionId (EPS wants at least 10 digits). */
export function newMerchantTransactionId() {
  return `${Date.now()}${crypto.randomInt(1000, 10000)}`;
}

/** Current USDT → BDT rate (admin setting, falling back to the env default). */
export async function getBdtRate() {
  const v = parseFloat(await getSetting('eps_bdt_rate'));
  return Number.isFinite(v) && v > 0 ? v : config.eps.defaultRate;
}

/** USD amount → BDT amount charged by EPS (rounded up to whole taka). */
export function toBdt(usdAmount, rate) {
  return Math.ceil(Number(usdAmount) * rate - 1e-9);
}

/**
 * Start a payment. Returns { transactionId, redirectUrl }.
 * `customer` = { name, phone?, email? } — EPS insists on a full address block,
 * so anything we don't know is filled from config.eps.customerDefaults.
 */
export async function initializePayment({ merchantTransactionId, orderId, bdtAmount, productName, customer = {} }) {
  const d = config.eps.customerDefaults;
  // Our own id goes in the path, so the return page never depends on how EPS
  // names (or appends) its query parameters.
  // EPS rejects URLs outside the merchant's registered domain, hence the
  // EPS_RETURN_BASE_URL / EPS_RETURN_URL settings (see config.js).
  const { returnBaseUrl, returnUrl: fixedReturnUrl } = config.eps;
  const returnUrl = (result) => {
    if (returnBaseUrl) return `${returnBaseUrl}/api/webhook/eps/return/${result}/${merchantTransactionId}`;
    // Sent exactly as normalised ("https://pixelsub.shop/"), no query added:
    // EPS rejected "https://pixelsub.shop?eps=success" as a domain mismatch.
    if (fixedReturnUrl) {
      try { return new URL(fixedReturnUrl).toString(); } catch { return fixedReturnUrl; }
    }
    return `${config.publicUrl}/api/webhook/eps/return/${result}/${merchantTransactionId}`;
  };
  const body = {
    merchantId,
    storeId,
    CustomerOrderId: orderId,
    merchantTransactionId,
    transactionTypeId: config.eps.transactionTypeId,
    financialEntityId: 0,
    transitionStatusId: 0,
    totalAmount: bdtAmount,
    ipAddress: '0.0.0.0',
    version: '1',
    successUrl: returnUrl('success'),
    failUrl: returnUrl('fail'),
    cancelUrl: returnUrl('cancel'),
    customerName: String(customer.name || d.name).replace(/[^\x20-\x7e]/g, '').trim().slice(0, 60) || d.name,
    customerEmail: customer.email || d.email,
    customerAddress: d.address,
    customerCity: d.city,
    customerState: d.city,
    customerPostcode: d.postcode,
    customerCountry: 'BD',
    customerPhone: customer.phone || d.phone,
    shippingMethod: 'NO',
    noOfItem: '1',
    productName: String(productName || orderId).replace(/[^\x20-\x7e]/g, '').trim().slice(0, 100) || orderId,
    productProfile: 'digital-goods',
    productCategory: 'Digital',
    valueA: orderId,
  };
  logger.info({ orderId, merchantTransactionId, bdtAmount, bridge: useBridge }, 'Creating EPS payment');
  if (useBridge) {
    const r = await bridge('POST', '/api/bot-eps/initialize', {
      merchantTransactionId, orderId, bdtAmount, productName: body.productName,
      customer: { name: body.customerName, email: customer.email, phone: customer.phone },
    });
    if (!r.redirectUrl) throw new Error('EPS bridge returned no payment link');
    return { transactionId: r.transactionId ? String(r.transactionId) : null, redirectUrl: r.redirectUrl };
  }
  let json;
  try {
    json = await call('POST', '/EPSEngine/InitializeEPS', { hashOf: merchantTransactionId, body });
  } catch (e) {
    cachedToken = null; // a stale token is a common cause; fetch a fresh one next time
    // Show what we sent: "Domain mismatch" errors are about these URLs.
    e.message += ` [successUrl=${body.successUrl}]`;
    throw e;
  }
  const redirectUrl = json.RedirectURL || json.redirectURL || json.redirectUrl;
  const transactionId = json.TransactionId || json.transactionId;
  if (!redirectUrl) throw new Error(`EPS InitializeEPS failed: ${json.ErrorMessage || json.errorMessage || json.ErrorCode || 'no RedirectURL'}`);
  return { transactionId: transactionId ? String(transactionId) : null, redirectUrl };
}

// Gateway trouble (5xx, timeout, dropped connection) is worth another try;
// a refusal (4xx, "Domain mismatch"…) would only be refused again.
function isTemporary(e) {
  return e.status >= 500 || e.name === 'TimeoutError' || (e.name === 'TypeError' && e.message === 'fetch failed');
}

const RETRY_WAITS_MS = [2_000, 5_000];
const RETRY_WINDOW_MS = 30_000; // no new attempt after this, so nobody waits for minutes

/**
 * Start a payment, trying again when EPS is briefly down. Returns
 * { merchantTransactionId, transactionId, redirectUrl }. Every attempt gets
 * its own merchantTransactionId: after a timeout EPS may already know the old
 * one. The customer never saw that link, so it can't be paid.
 */
export async function createPayment(args, { waitsMs = RETRY_WAITS_MS, windowMs = RETRY_WINDOW_MS } = {}) {
  const startedAt = Date.now();
  for (let attempt = 0; ; attempt++) {
    const merchantTransactionId = newMerchantTransactionId();
    try {
      return { merchantTransactionId, ...(await initializePayment({ ...args, merchantTransactionId })) };
    } catch (e) {
      const waitMs = waitsMs[attempt];
      if (waitMs === undefined || !isTemporary(e) || Date.now() - startedAt + waitMs > windowMs) throw e;
      logger.warn({ orderId: args.orderId, attempt: attempt + 1, err: e.message.slice(0, 120) }, 'EPS payment failed — trying again');
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

/** Authoritative status of a payment, looked up by our merchantTransactionId. */
export async function getTransaction(merchantTransactionId) {
  if (useBridge) return bridge('GET', `/api/bot-eps/status/${encodeURIComponent(merchantTransactionId)}`);
  const q = `merchantTransactionId=${encodeURIComponent(merchantTransactionId)}`;
  return call('GET', `/EPSEngine/CheckMerchantTransactionStatus?${q}`, { hashOf: merchantTransactionId });
}

// EPS replies in PascalCase today; read camelCase too in case that changes.
export function field(info, name) {
  return info?.[name] ?? info?.[name.charAt(0).toLowerCase() + name.slice(1)];
}

export function isConfigured() {
  return useBridge || Boolean(username && password && hashKey && merchantId && storeId);
}

/** May customers start NEW EPS payments (credentials set and admin switch on)? */
export async function isEnabled() {
  if (!isConfigured()) return false;
  return (await getSetting('eps_enabled')) !== 'false';
}
