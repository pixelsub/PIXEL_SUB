import crypto from 'crypto';
import config from '../config.js';
import logger from '../logger.js';
import { getSetting } from '../services/settings.js';

// NOWPayments (https://nowpayments.io): USDT on BNB Smart Chain (BEP20) only.
//
// Flow: we create a payment (POST /payment) and show its deposit address and
// exact amount in the chat, so the customer never leaves the bot. NOWPayments
// POSTs signed IPN callbacks (HMAC-SHA512 over the key-sorted JSON body) as it
// progresses; we always re-read the payment with GET /payment/:id — that
// server-to-server answer is what delivery is based on. The payment_id is
// known from the start and stored on the order (paymentRef), so the poller and
// the "Check Payment Status" button work even if no IPN ever arrives.
//
// Orders made before this used a hosted invoice page (payUrl) and learn their
// payment_id from the first IPN; they are still settled the same way.

const { apiKey, ipnSecret, apiBase } = config.nowpayments;

// confirmed = confirmed on-chain, sending = being forwarded to our wallet,
// finished = done. The customer's funds are final from `confirmed` on.
export const PAID_STATUSES = new Set(['confirmed', 'sending', 'finished']);
export const UNDERPAID_STATUSES = new Set(['partially_paid']);
export const FAILED_STATUSES = new Set(['failed', 'refunded', 'expired']);

async function request(method, path, body) {
  const res = await fetch(`${apiBase}${path}`, {
    method,
    headers: { 'x-api-key': apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`NOWPayments ${path} returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const err = new Error(`NOWPayments ${path} error (${res.status}): ${json.message || json.code || text.slice(0, 200)}`);
    err.nowpayments = json;
    throw err;
  }
  return json;
}

export const PAY_CURRENCY = 'usdtbsc'; // USDT on BNB Smart Chain (BEP20)

/**
 * Create a payment and get the address to pay to.
 * Throws with code AMOUNT_TOO_SMALL when it is under NOWPayments' minimum.
 * @returns {{ id: string, address: string, amount: string, payMinutes: number|null }}
 */
export async function createPayment({ amount, currency, orderId, description }) {
  const callbackUrl = `${config.publicUrl}/api/webhook/nowpayments`;
  const body = {
    price_amount: Number(Number(amount).toFixed(2)),
    price_currency: String(currency || config.shop.currency).toLowerCase(),
    pay_currency: PAY_CURRENCY,
    order_id: orderId,
    // ASCII only: non-ASCII characters are serialized differently by
    // NOWPayments' IPN signer and broke signature checks.
    order_description: String(description || orderId).replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200) || orderId,
    ipn_callback_url: callbackUrl,
    // NOWPayments fees go on top of the customer's amount. Only valid with a
    // fixed rate, so both flags travel together.
    ...(config.nowpayments.feePaidByUser ? { is_fixed_rate: true, is_fee_paid_by_user: true } : {}),
  };
  logger.info({ orderId, amount: body.price_amount, callbackUrl }, 'Creating NOWPayments payment');
  let p;
  try {
    p = await request('POST', '/payment', body);
  } catch (e) {
    if (e.nowpayments?.code === 'AMOUNT_MINIMAL_ERROR' || /too small|less than minimal|minimal amount/i.test(e.message)) e.code = 'AMOUNT_TOO_SMALL';
    throw e;
  }
  // Customers send money to whatever we show, so show nothing that is not
  // plainly a BEP20 USDT payment for this order.
  const ok = p?.payment_id && /^0x[0-9a-fA-F]{40}$/.test(p.pay_address || '') && Number(p.pay_amount) > 0
    && String(p.pay_currency).toLowerCase() === PAY_CURRENCY && String(p.order_id) === String(orderId);
  if (!ok) throw new Error('NOWPayments payment response is not a USDT BEP20 payment for this order');
  const until = Date.parse(p.expiration_estimate_date || p.valid_until || '');
  const minutes = Math.floor((until - Date.now()) / 60_000);
  return {
    id: String(p.payment_id),
    address: p.pay_address,
    amount: String(p.pay_amount),
    payMinutes: minutes > 0 ? Math.min(minutes, config.shop.orderExpiryMin) : null,
  };
}

/** Authoritative payment status (server-to-server, API key auth). */
export async function getPayment(paymentId) {
  return request('GET', `/payment/${encodeURIComponent(String(paymentId))}`);
}

// Recursively sort object keys — NOWPayments signs the key-sorted JSON.
function sortObject(value) {
  if (Array.isArray(value)) return value.map(sortObject);
  if (value && typeof value === 'object') {
    return Object.keys(value)
      .sort()
      .reduce((acc, k) => { acc[k] = sortObject(value[k]); return acc; }, {});
  }
  return value;
}

// PHP-style json_encode escapes non-ASCII as \uXXXX and "/" as "\/"; Node's
// JSON.stringify does neither. NOWPayments' signer may use either style, so we
// accept a signature over any of these equivalent serializations.
const escapeUnicode = (s) => s.replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
const escapeSlashes = (s) => s.replace(/\//g, '\\/');

/** Verify the x-nowpayments-sig header of an IPN callback. */
export function verifyIpnSignature(body, signature) {
  if (!ipnSecret || !signature || !body || typeof body !== 'object') return false;
  const json = JSON.stringify(sortObject(body));
  const candidates = new Set([json, escapeUnicode(json), escapeSlashes(json), escapeSlashes(escapeUnicode(json))]);
  const got = Buffer.from(String(signature).trim().toLowerCase(), 'utf8');
  for (const c of candidates) {
    const expected = Buffer.from(crypto.createHmac('sha512', ipnSecret).update(c).digest('hex'), 'utf8');
    if (expected.length === got.length && crypto.timingSafeEqual(expected, got)) return true;
  }
  return false;
}

/**
 * How far short a partially_paid payment landed, in percent, comparing the
 * crypto actually received with the crypto that was asked for.
 */
export function shortfallPercent(info) {
  const want = Number(info?.pay_amount);
  const got = Number(info?.actually_paid);
  if (!Number.isFinite(want) || want <= 0 || !Number.isFinite(got) || got < 0) return null;
  if (got >= want) return 0;
  return ((want - got) / want) * 100;
}

export function isConfigured() {
  return Boolean(apiKey && ipnSecret);
}

/** May customers start NEW NOWPayments payments (keys set and admin switch on)? */
export async function isEnabled() {
  if (!isConfigured()) return false;
  return (await getSetting('nowpayments_enabled')) !== 'false';
}
