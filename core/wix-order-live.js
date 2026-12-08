'use strict';

/**
 * Re-buy guard support: ask Wix whether one pricing-plan order is still ACTIVE.
 *
 * Why: the re-buy guard (core/grant-revoke.js plan cancel, core/queue-worker.js seat
 * cascade) keeps a door when the person "still pays for this plan on another order",
 * read from member_billing. A bill can be stale: the 2026-11-05 and 2026-11-10 lockouts
 * left the OLD orders' bills 'active' after Wix had cancelled them. Trusting such a bill
 * would keep a door for someone who no longer pays. Wix paying is the source of truth
 * (rule 1), so before the guard keeps a door it checks the other order with Wix.
 *
 * Reuses adapters/wix/wix-plans-api.listActiveOrders (the same read reconcileMember
 * uses) — ACTIVE means inside Wix's lifecycle, including a grace period.
 *
 * @returns {Promise<true|false|null>}
 *   true  — Wix lists the order as ACTIVE
 *   false — Wix was read fully and the order is not ACTIVE (stale bill)
 *   null  — could not ask (no key/site, or the read failed). Callers keep today's
 *           local answer and log it; a Wix outage never removes a door (OB-87).
 */
const db = require('../db');
const { decryptApiKey } = require('./crypto-utils');
const { listActiveOrders } = require('../adapters/wix/wix-plans-api');
const { log } = require('./logger');

async function isWixOrderActive(tenantId, orderId) {
  if (!tenantId || !orderId) return null;
  try {
    const res = await db.query(
      `SELECT source_api_key, source_site_id FROM clients WHERE id = $1`,
      [tenantId]
    );
    const row = res.rows[0];
    if (!row || !row.source_api_key || !row.source_site_id) {
      log.warn('wix.order_live_check.unavailable', {
        clientId: tenantId, orderId, reason: 'no_wix_key_or_site',
      });
      return null;
    }
    const orders = await listActiveOrders(decryptApiKey(row.source_api_key), row.source_site_id);
    const active = orders.some(o => {
      const id = o && o.rawOrder ? (o.rawOrder.id || o.rawOrder._id) : null;
      return id === orderId;
    });
    return active;
  } catch (err) {
    log.warn('wix.order_live_check.unavailable', {
      clientId: tenantId, orderId, reason: 'wix_read_failed',
      errorCode: (err && (err.code || err.statusCode)) || null,
    });
    return null;
  }
}

module.exports = { isWixOrderActive };
