import crypto from 'node:crypto';
import express from 'express';
import { syncSupplier } from '../../suppliers/index.js';
import prisma from '../../db.js';
import logger from '../../logger.js';
import { verifyWebhookSignature } from '../../payments/cryptomus.js';
import { verifyIpnSignature } from '../../payments/nowpayments.js';
import { reconcileOrder, logEvent } from '../../services/orders.js';

const router = express.Router();

// Cryptomus payment callback. We ALWAYS re-verify the real status via the API
// inside reconcileOrder(), so a spoofed webhook cannot trigger delivery.
router.post('/cryptomus', async (req, res) => {
  const body = req.body || {};
  const sigOk = verifyWebhookSignature(body);
  if (!sigOk) {
    logger.warn({ order_id: body.order_id, uuid: body.uuid }, 'webhook signature check failed (will still verify via API)');
  }

  // Ack fast so Cryptomus doesn't retry storm; do the work but keep it quick.
  try {
    const order = await prisma.order.findFirst({
      where: {
        OR: [
          body.order_id ? { invoiceOrderId: String(body.order_id) } : undefined,
          body.uuid ? { invoiceUuid: String(body.uuid) } : undefined,
        ].filter(Boolean),
      },
    });

    if (!order) {
      logger.warn({ order_id: body.order_id, uuid: body.uuid }, 'webhook: order not found');
      return res.status(200).json({ ok: true, note: 'order not found' });
    }

    // Authoritative re-check + deliver if paid.
    const status = await reconcileOrder(order);
    logger.info({ order: order.publicId, status }, 'webhook processed');
    return res.status(200).json({ ok: true });
  } catch (e) {
    logger.error({ err: e.message }, 'webhook processing error');
    // Return 200 anyway; the poller will catch it on the next tick.
    return res.status(200).json({ ok: true, note: 'deferred to poller' });
  }
});

// NOWPayments IPN callback. The signature is a first-line filter only, like
// Cryptomus: a real payment once went undelivered because the signer's JSON
// serialization differed from ours. Delivery is decided solely by
// reconcileOrder() re-reading the payment from the NOWPayments API, which
// requires that payment to carry THIS order's order_id and full price — so a
// forged IPN can at worst trigger a harmless lookup.
// The global express.json only parses application/json; read anything else
// (text/plain, form-encoded) here so an IPN is never seen as an empty body.
function parseIpnBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) && Object.keys(req.body).length) return req.body;
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : typeof req.body === 'string' ? req.body : '';
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { /* not JSON */ }
  try { return Object.fromEntries(new URLSearchParams(raw)); } catch { return {}; }
}

router.post('/nowpayments', express.text({ type: () => true, limit: '1mb' }), async (req, res) => {
  const body = parseIpnBody(req);
  logger.info(
    { order_id: body.order_id, payment_id: body.payment_id, status: body.payment_status, contentType: req.get('content-type') },
    'NOWPayments IPN received'
  );
  if (!body.order_id || !body.payment_id) return res.status(400).json({ ok: false });
  const sigOk = verifyIpnSignature(body, req.get('x-nowpayments-sig'));
  if (!sigOk) {
    logger.warn({ order_id: body.order_id, payment_id: body.payment_id }, 'NOWPayments IPN signature check failed (will still verify via API)');
  }

  try {
    const order = await prisma.order.findFirst({ where: { invoiceOrderId: String(body.order_id), method: 'NOWPAYMENTS' } });
    if (!order) {
      logger.warn({ order_id: body.order_id, payment_id: body.payment_id }, 'NOWPayments IPN: order not found');
      return res.status(200).json({ ok: true, note: 'order not found' });
    }
    // Visible in the dashboard order timeline, so failures can be diagnosed without server logs.
    await logEvent(order.id, 'ipn', `NOWPayments: ${body.payment_status} · payment ${body.payment_id} · signature ${sigOk ? 'ok' : 'INVALID'}`);
    const status = await reconcileOrder(order, {
      paymentId: String(body.payment_id),
      signedIpn: sigOk ? body : undefined,
    });
    logger.info({ order: order.publicId, ipnStatus: body.payment_status, status }, 'NOWPayments IPN processed');
    return res.status(200).json({ ok: true });
  } catch (e) {
    logger.error({ err: e.message }, 'NOWPayments IPN processing error');
    // 500 so NOWPayments retries; the stored paymentRef also lets the poller catch it.
    return res.status(500).json({ ok: false });
  }
});

// EPS return page. EPS sends the customer's BROWSER here (success / fail /
// cancel URL) with the result in the query string. None of that is trusted:
// the order is found by its merchantTransactionId and reconcileOrder() reads
// the real status from the EPS API before anything is delivered.
function epsPage(title, message, ok, botLink) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const button = botLink ? `<a href="${esc(botLink)}" style="display:inline-block;margin-top:20px;padding:12px 22px;background:#229ED9;color:#fff;border-radius:10px;text-decoration:none;font-weight:600">Back to Telegram</a>` : '';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="font-family:system-ui,sans-serif;background:#0f1115;color:#e8e8ea;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0">
<div style="max-width:420px;padding:32px;text-align:center"><div style="font-size:56px">${ok ? '✅' : '⚠️'}</div><h2>${esc(title)}</h2><p style="color:#a9abb3;line-height:1.5">${esc(message)}</p>${button}</div></body></html>`;
}

async function epsReturn(req, res) {
  const q = req.query || {};
  const mtid = String(req.params.mtid || '').trim();
  const result = String(req.params.result || '').toLowerCase();
  logger.info({ mtid, result, status: q.Status || q.status }, 'EPS return');
  let botLink = null;
  try {
    const { getBotUsername } = await import('../../services/channel.js');
    const u = await getBotUsername();
    if (u) botLink = `https://t.me/${u}`;
  } catch { /* link is optional */ }

  try {
    const order = mtid && /^\d{10,30}$/.test(mtid)
      ? await prisma.order.findFirst({ where: { method: 'EPS', paymentRef: mtid } })
      : null;
    // Paid from a reseller's bot: "Back to Telegram" goes back to that bot.
    if (order?.resellerBotId) {
      const { tenantFor } = await import('../../reseller/registry.js');
      const t = tenantFor(order.resellerBotId);
      if (t?.username) botLink = `https://t.me/${t.username}`;
    }
    if (!order) {
      return res.status(200).send(epsPage('Payment status', result === 'success'
        ? 'If your payment went through, your order will arrive in Telegram automatically within a minute.'
        : 'Your payment was not completed. You can go back to Telegram and try again.', result === 'success', botLink));
    }
    await logEvent(order.id, 'ipn', `EPS return: ${result || '?'} · status ${q.Status || q.status || '?'}`);
    const status = await reconcileOrder(order);
    const fresh = await prisma.order.findUnique({ where: { id: order.id } });
    const done = ['PAID', 'DELIVERED'].includes(fresh?.status) || status === 'PAID';
    if (done) {
      return res.status(200).send(epsPage('Payment successful', fresh.kind === 'TOPUP'
        ? 'Your wallet has been topped up. Go back to Telegram to see your new balance.'
        : 'Thank you! Your order has been sent to you in Telegram.', true, botLink));
    }
    if (result === 'success') {
      return res.status(200).send(epsPage('Confirming payment…', 'We are confirming your payment with EPS. Your order will arrive in Telegram automatically in a minute or two.', true, botLink));
    }
    return res.status(200).send(epsPage(result === 'cancel' ? 'Payment cancelled' : 'Payment failed',
      'No money was taken for this order. Go back to Telegram and tap Pay Now to try again.', false, botLink));
  } catch (e) {
    logger.error({ err: e.message, mtid }, 'EPS return processing error');
    return res.status(200).send(epsPage('Payment status', 'We could not confirm your payment right now. If you paid, your order will still arrive in Telegram automatically.', false, botLink));
  }
}
// GET per the EPS guide; POST accepted too in case EPS form-posts the result.
router.get('/eps/return/:result/:mtid', epsReturn);
router.post('/eps/return/:result/:mtid', express.urlencoded({ extended: false }), epsReturn);

// Hangout restock webhook. Set it up by sending `/api webhook <PUBLIC_URL>/api/webhook/hangout`
// to @hangoutrobot, then put the signing key it gives you in HANGOUT_WEBHOOK_SECRET.
// The payload is never trusted for data: a verified event only triggers a fresh
// sync of the Hangout supplier(s), and syncSupplier announces anything that
// went from 0 to in stock to all users.
const MAX_SKEW_MS = 5 * 60 * 1000;
const seenEvents = new Map(); // event id -> ts (deliveries can be retried)

function safeEqualHex(a, b) {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

router.post('/hangout', async (req, res) => {
  const secret = process.env.HANGOUT_WEBHOOK_SECRET || '';
  if (!secret) return res.status(503).json({ ok: false, error: 'webhook secret not configured' });

  const eventId = String(req.get('x-hangout-event-id') || '');
  const timestamp = String(req.get('x-hangout-timestamp') || '');
  const signature = String(req.get('x-hangout-signature') || '').replace(/^sha256=/i, '');
  const raw = req.rawBody;
  if (!eventId || !timestamp || !signature || !raw) return res.status(400).json({ ok: false });

  let tsMs = Number(timestamp);
  if (!Number.isFinite(tsMs)) tsMs = Date.parse(timestamp);
  if (tsMs < 1e12) tsMs *= 1000; // seconds -> ms
  if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > MAX_SKEW_MS) {
    return res.status(401).json({ ok: false, error: 'stale timestamp' });
  }

  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${eventId}.`).update(raw).digest('hex');
  if (!safeEqualHex(expected, signature.toLowerCase())) {
    logger.warn({ eventId }, 'hangout webhook signature mismatch');
    return res.status(401).json({ ok: false, error: 'bad signature' });
  }

  // Dedupe by event id, then ack with 2xx straight away.
  const now = Date.now();
  for (const [id, ts] of seenEvents) if (now - ts > 60 * 60 * 1000) seenEvents.delete(id);
  if (seenEvents.has(eventId)) return res.status(200).json({ ok: true, duplicate: true });
  seenEvents.set(eventId, now);
  res.status(200).json({ ok: true });

  try {
    const suppliers = await prisma.supplier.findMany({ where: { isActive: true, type: 'hangout' }, select: { id: true } });
    for (const s of suppliers) {
      await syncSupplier(s.id).catch((e) => logger.warn({ err: e.message }, 'hangout webhook sync failed'));
    }
    logger.info({ eventId, suppliers: suppliers.length }, 'hangout restock webhook processed');
  } catch (e) {
    logger.error({ err: e.message }, 'hangout webhook processing error');
  }
});

export default router;
