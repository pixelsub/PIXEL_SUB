import dotenv from 'dotenv';
dotenv.config();

function required(name) {
  const v = process.env[name];
  if (!v || v.trim() === '') {
    // Don't hard-crash for optional-at-boot values; surface clearly instead.
    return '';
  }
  return v.trim();
}

function int(name, fallback) {
  const v = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) ? v : fallback;
}

function float(name, fallback) {
  const v = parseFloat(process.env[name] ?? '');
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

// Derive the public URL. Railway exposes RAILWAY_PUBLIC_DOMAIN.
function derivePublicUrl() {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  return `http://localhost:${int('PORT', 8080)}`;
}

const config = {
  env: process.env.NODE_ENV || 'development',
  isProd: (process.env.NODE_ENV || 'development') === 'production',
  port: int('PORT', 8080),
  publicUrl: derivePublicUrl(),
  // Customer-facing website for the "Buy in website" button in the bot menu.
  // Override with WEBSITE_URL; set it to "off" to hide the button.
  websiteUrl: (() => {
    const v = (process.env.WEBSITE_URL ?? 'https://reseller.pixelsub.shop').trim();
    return /^https?:\/\//i.test(v) ? v : '';
  })(),

  telegram: {
    token: required('BOT_TOKEN'),
    adminIds: (process.env.ADMIN_TELEGRAM_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    supportUsername: (process.env.SUPPORT_USERNAME || '').replace(/^@/, ''),
    supportTelegramId: (process.env.SUPPORT_TELEGRAM_ID || '').trim(),
    // WhatsApp number, digits only (no +) for wa.me links
    whatsapp: (process.env.SUPPORT_WHATSAPP || '').replace(/[^\d]/g, ''),
  },

  database: {
    url: required('DATABASE_URL'),
    provider: process.env.DB_PROVIDER || 'postgresql',
    // Postgres supports case-insensitive search; SQLite (dev) does not.
    searchMode: (process.env.DB_PROVIDER || 'postgresql') === 'sqlite' ? undefined : 'insensitive',
  },

  cryptomus: {
    merchantId: required('CRYPTOMUS_MERCHANT_ID'),
    paymentKey: required('CRYPTOMUS_PAYMENT_API_KEY'),
    payoutKey: required('CRYPTOMUS_PAYOUT_API_KEY'),
    apiBase: 'https://api.cryptomus.com/v1',
    // Cryptomus flags a payment `wrong_amount` when the received value lands
    // even fractionally under the invoice — a customer sending a round 10 USDT
    // for a $10 order arrives ~0.1% short once the USDT rate is applied, and
    // would otherwise be told their payment failed while their money sits in
    // the merchant account. Anything short by up to this percentage is treated
    // as paid and delivered automatically.
    underpayTolerancePct: float('CRYPTOMUS_UNDERPAY_TOLERANCE_PCT', 2),
  },

  nowpayments: {
    apiKey: required('NOWPAYMENTS_API_KEY'),
    ipnSecret: required('NOWPAYMENTS_IPN_SECRET'),
    apiBase: (process.env.NOWPAYMENTS_API_BASE || 'https://api.nowpayments.io/v1').replace(/\/+$/, ''),
    // partially_paid payments short by up to this % are delivered automatically.
    underpayTolerancePct: float('NOWPAYMENTS_UNDERPAY_TOLERANCE_PCT', 2),
    // Customer pays the NOWPayments fees on top of the price (invoice flag
    // is_fee_paid_by_user; NOWPayments forces a fixed rate, frozen ~10 min).
    // Set NOWPAYMENTS_FEE_PAID_BY_USER=false to absorb the fees yourself.
    feePaidByUser: (process.env.NOWPAYMENTS_FEE_PAID_BY_USER ?? 'true').trim().toLowerCase() !== 'false',
  },

  // EPS (eps.com.bd) — BDT payments: bKash, Nagad, Rocket, cards, banking.
  eps: {
    username: required('EPS_USERNAME'),
    password: required('EPS_PASSWORD'),
    hashKey: required('EPS_HASH_KEY'),
    merchantId: required('EPS_MERCHANT_ID'),
    storeId: required('EPS_STORE_ID'),
    // EPS_ENV=sandbox (or test/demo/dev) → sandbox API; anything else → live.
    // EPS_API_BASE, when set, overrides both.
    env: /^(sandbox|test|demo|dev|development)$/i.test((process.env.EPS_ENV || '').trim()) ? 'sandbox' : 'live',
    apiBase: (
      process.env.EPS_API_BASE ||
      (/^(sandbox|test|demo|dev|development)$/i.test((process.env.EPS_ENV || '').trim())
        ? 'https://sandboxpgapi.eps.com.bd/v1'
        : 'https://pgapi.eps.com.bd/v1')
    ).trim().replace(/\/+$/, ''),
    // EPS only accepts return URLs on the merchant's registered domain
    // (pixelsub.shop). Either:
    //   EPS_RETURN_BASE_URL — an origin on that domain that routes to THIS app
    //     (e.g. https://pay.pixelsub.shop) → customers see our return page; or
    //   EPS_RETURN_URL — any page on that domain (e.g. https://pixelsub.shop);
    //     customers land there and the poller confirms the payment.
    returnBaseUrl: (process.env.EPS_RETURN_BASE_URL || '').trim().replace(/\/+$/, ''),
    returnUrl: (process.env.EPS_RETURN_URL || '').trim(),
    // Bridge through the website (it is on EPS's registered domain). When both
    // are set, the bot never calls EPS directly:
    //   EPS_BRIDGE_URL    — the website, e.g. https://pixelsub.shop
    //   EPS_BRIDGE_SECRET — same value as BOT_EPS_SECRET on the website
    bridgeUrl: (process.env.EPS_BRIDGE_URL || '').trim().replace(/\/+$/, ''),
    bridgeSecret: (process.env.EPS_BRIDGE_SECRET || '').trim(),
    // USDT → BDT rate used until an admin changes it in the dashboard.
    defaultRate: float('EPS_USDT_BDT_RATE', 128) || 128,
    // 1 = Web, 2 = Android, 3 = iOS (EPS guide).
    transactionTypeId: int('EPS_TRANSACTION_TYPE_ID', 1),
    // EPS requires a full customer address; we only know the Telegram name.
    customerDefaults: {
      name: 'Pixelsub Customer',
      email: (process.env.EPS_CUSTOMER_EMAIL || 'customer@pixelsub.shop').trim(),
      phone: (process.env.EPS_CUSTOMER_PHONE || '01700000000').trim(),
      address: 'Dhaka',
      city: 'Dhaka',
      postcode: '1000',
    },
  },

  binance: {
    payId: (process.env.BINANCE_PAY_ID || '').trim(),
    // Read-only API credentials used to auto-verify incoming Binance Pay
    // transfers. Must have ONLY "Enable Reading" — never withdrawals.
    apiKey: (process.env.BINANCE_API_KEY || '').trim(),
    apiSecret: (process.env.BINANCE_API_SECRET || '').trim(),
    // How far under the invoiced amount an incoming transfer may land and
    // still be accepted (exchange-rate drift on round USDT sends).
    tolerancePct: float('BINANCE_MATCH_TOLERANCE_PCT', 2),
  },

  bybit: {
    // BYBIT_UID is preferred; BYBIT_PAY_ID accepted as a fallback so existing
    // Railway deployments work without adding a new variable.
    uid: (process.env.BYBIT_UID || process.env.BYBIT_PAY_ID || '').trim(),
    // Read-only API credentials used to auto-verify incoming Bybit internal
    // transfers. Must have ONLY "Read" permission — never withdrawals.
    apiKey: (process.env.BYBIT_API_KEY || '').trim(),
    apiSecret: (process.env.BYBIT_API_SECRET || '').trim(),
    tolerancePct: float('BYBIT_MATCH_TOLERANCE_PCT', 2),
  },

  // Payment methods verified by hand: the customer sends funds straight to the
  // owner's exchange account, then an admin confirms it in Telegram. Adding
  // another exchange means adding one entry here — everything downstream
  // (buttons, checkout, top-ups, admin approval, poller exclusion) is driven
  // off this list. Only entries with an id configured are offered.
  manualMethods: [
    { key: 'BINANCE', label: 'Binance', emoji: '🟡', idLabel: 'Binance ID', payId: (process.env.BINANCE_PAY_ID || '').trim() },
    // BYBIT_UID is the primary env var; BYBIT_PAY_ID kept for backward-compatibility.
    { key: 'BYBIT', label: 'Bybit', emoji: '🟠', idLabel: 'Bybit UID', payId: (process.env.BYBIT_UID || process.env.BYBIT_PAY_ID || '').trim() },
  ].filter((m) => m.payId),

  admin: {
    username: process.env.ADMIN_USERNAME || 'admin',
    password: process.env.ADMIN_PASSWORD || 'admin',
    jwtSecret: process.env.JWT_SECRET || 'dev-insecure-secret-change-me',
  },

  shop: {
    currency: process.env.CURRENCY || 'USD',
    pollIntervalSec: int('PAYMENT_POLL_INTERVAL', 45),
    orderExpiryMin: int('ORDER_EXPIRY_MINUTES', 60),
  },
};

// True when Binance transfers can be confirmed against the exchange, which is
// what lets the UI advertise "(Auto)" instead of promising a human will check.
config.binanceAutoVerify = Boolean(
  config.binance.apiKey && config.binance.apiSecret && config.binance.payId
);
// True when Bybit internal transfers can be auto-verified via Bybit V5 API.
config.bybitAutoVerify = Boolean(
  config.bybit.apiKey && config.bybit.apiSecret && config.bybit.uid
);
config.cryptoAutoVerify = Boolean(config.cryptomus.merchantId && config.cryptomus.paymentKey);

// Fast lookups for the manual methods above.
config.manualMethodKeys = new Set(config.manualMethods.map((m) => m.key));
config.manualMethod = (key) => config.manualMethods.find((m) => m.key === key) || null;

// A gentle self-check so misconfiguration is obvious in logs at boot.
config.missing = [];
if (!config.telegram.token) config.missing.push('BOT_TOKEN');
if (!config.database.url) config.missing.push('DATABASE_URL');
if (!config.cryptomus.merchantId) config.missing.push('CRYPTOMUS_MERCHANT_ID');
if (!config.cryptomus.paymentKey) config.missing.push('CRYPTOMUS_PAYMENT_API_KEY');

export default config;
