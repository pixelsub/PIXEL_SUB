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

const { username, password, hashKey, merchantId, storeId, apiBase } = config.eps;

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

async function call(method, path, { hashOf, body, auth = true, retried = false } = {}) {
  const headers = { 'x-hash': xHash(hashOf) };
  const origin = merchantOrigin();
  if (origin) { headers.Origin = origin; headers.Referer = `${origin}/`; }
  if (body) headers['Content-Type'] = 'application/json';
  if (auth) headers.Authorization = `Bearer ${await getToken()}`;
  const res = await fetch(`${apiBase}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  // An expired/invalid bearer token makes EPS answer 401/403 — or a bare 404
  // with an empty body on /EPSEngine/*. Drop the cached token and retry once
  // with a fresh one before giving up.
  if (auth && !retried && (res.status === 401 || res.status === 403 || (res.status === 404 && !text.trim()))) {
    logger.warn({ path, status: res.status }, 'EPS rejected the cached token; retrying with a fresh one');
    cachedToken = null;
    return call(method, path, { hashOf, body, auth, retried: true });
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`EPS ${path} returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    if (res.status === 401) cachedToken = null;
    throw new Error(`EPS ${path} error (${res.status}): ${json.errorMessage || json.ErrorMessage || json.title || text.slice(0, 200)}`);
  }
  return json;
}

async function getToken() {
  if (cachedToken && cachedToken.expiresAt - Date.now() > 60_000) return cachedToken.token;
  const json = await call('POST', '/Auth/GetToken', { hashOf: username, body: { userName: username, password }, auth: false });
  if (!json.token) throw new Error(`EPS GetToken failed: ${json.errorMessage || json.errorCode || 'no token'}`);
  // expireDate has no zone (EPS means Bangladesh time, but Date.parse reads it
  // in the server's zone — on a UTC server that's 6 h too late, so we kept
  // using a dead token). Never cache longer than 20 minutes.
  const exp = Date.parse(json.expireDate);
  const cap = Date.now() + 20 * 60_000;
  cachedToken = { token: json.token, expiresAt: Number.isFinite(exp) ? Math.min(exp, cap) : cap };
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
  logger.info({ orderId, merchantTransactionId, bdtAmount }, 'Creating EPS payment');
  let json;
  try {
    json = await call('POST', '/EPSEngine/InitializeEPS', { hashOf: merchantTransactionId, body });
  } catch (e) {
    // Show what we sent: "Domain mismatch" errors are about these URLs.
    e.message += ` [successUrl=${body.successUrl}]`;
    throw e;
  }
  const redirectUrl = json.RedirectURL || json.redirectURL || json.redirectUrl;
  const transactionId = json.TransactionId || json.transactionId;
  if (!redirectUrl) throw new Error(`EPS InitializeEPS failed: ${json.ErrorMessage || json.errorMessage || json.ErrorCode || 'no RedirectURL'}`);
  return { transactionId: transactionId ? String(transactionId) : null, redirectUrl };
}

/** Authoritative status of a payment, looked up by our merchantTransactionId. */
export async function getTransaction(merchantTransactionId) {
  const q = `merchantTransactionId=${encodeURIComponent(merchantTransactionId)}`;
  return call('GET', `/EPSEngine/CheckMerchantTransactionStatus?${q}`, { hashOf: merchantTransactionId });
}

// EPS replies in PascalCase today; read camelCase too in case that changes.
export function field(info, name) {
  return info?.[name] ?? info?.[name.charAt(0).toLowerCase() + name.slice(1)];
}

export function isConfigured() {
  return Boolean(username && password && hashKey && merchantId && storeId);
}

/** May customers start NEW EPS payments (credentials set and admin switch on)? */
export async function isEnabled() {
  if (!isConfigured()) return false;
  return (await getSetting('eps_enabled')) !== 'false';
}
