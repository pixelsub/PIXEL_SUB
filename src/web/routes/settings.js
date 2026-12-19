import express from 'express';
import { requireAuth } from '../auth.js';
import { getAllSettings, setSettings, DEFAULT_SETTINGS } from '../../services/settings.js';
import config from '../../config.js';
import { isConfigured } from '../../payments/cryptomus.js';
import { isConfigured as nowpaymentsConfigured } from '../../payments/nowpayments.js';
import { isConfigured as epsConfigured } from '../../payments/eps.js';
import { syncCustomerCommands } from '../../services/referrals.js';

const router = express.Router();
router.use(requireAuth);

// Editable text settings + read-only runtime/config health
router.get('/', async (req, res) => {
  const settings = await getAllSettings(true);
  res.json({
    settings,
    defaults: DEFAULT_SETTINGS,
    runtime: {
      publicUrl: config.publicUrl,
      webhookUrl: `${config.publicUrl}/api/webhook/cryptomus`,
      currency: config.shop.currency,
      pollIntervalSec: config.shop.pollIntervalSec,
      orderExpiryMin: config.shop.orderExpiryMin,
      botConfigured: Boolean(config.telegram.token),
      cryptomusConfigured: isConfigured(),
      nowpaymentsConfigured: nowpaymentsConfigured(),
      nowpaymentsIpnUrl: `${config.publicUrl}/api/webhook/nowpayments`,
      epsConfigured: epsConfigured(),
      epsDefaultRate: config.eps.defaultRate,
      adminTelegramIds: config.telegram.adminIds,
      supportUsername: config.telegram.supportUsername,
      env: config.env,
      missing: config.missing,
    },
  });
});

router.put('/', async (req, res) => {
  const incoming = req.body?.settings || {};
  // Only persist known keys to keep the store tidy.
  const allowed = Object.keys(DEFAULT_SETTINGS);
  const toSave = {};
  for (const k of allowed) {
    if (incoming[k] !== undefined) toSave[k] = String(incoming[k]);
  }
  if (Object.keys(toSave).length) await setSettings(toSave);
  // Keep /invite in the bot's command list in step with the referral switch.
  if (toSave.referral_enabled !== undefined) await syncCustomerCommands();
  const settings = await getAllSettings(true);
  res.json({ ok: true, settings });
});

export default router;
