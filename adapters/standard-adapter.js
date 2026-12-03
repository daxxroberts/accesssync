/**
 * standard-adapter.js
 * Standard Adapter Layer (Layer 3)
 *
 * Responsibilities (DR-023):
 * - Exclusively owns member_master UPSERT and SELECT
 * - Exclusively owns member_access status writes (replaces member_access_state)
 * - Acquires and releases the in_flight lock via FOR UPDATE NOWAIT (Q-2)
 * - Writes client_activity_summary daily UPSERT (DR-024)
 *
 * Core Engine (Layer 4) never writes member_master or member_access directly.
 * All DB interaction for identity and state flows through this module.
 */

const db = require('../db');
const hardwareAdapter = require('./hardware-adapter');
const { log } = require('../core/logger');
const { getTraceId, setTraceContext, getActor } = require('../core/trace-context');

// member_access_sources.failure_reason on a row a location lapse suspended. It is the
// only thing that tells those rows apart from a payment.failed suspend (also 'failed'),
// so location reactivation restores exactly what the lapse turned off.
const LOCATION_LAPSE_REASON = 'location_lapse';

// member_access_sources.failure_reason on a row a Wix plan pause turned off
// (orderPaused → payment.failed). Per plan: only the paused plan's rows carry it, so
// the resume of THAT plan (orderResumed → payment.recovered) restores exactly them,
// and a cancel of another plan never deletes the Kisi user of a member who is only
// paused (finalizeRevoke refuses while one remains).
const PLAN_PAUSE_REASON = 'plan_paused';

// Which rows a pause / resume of one plan touches. $1 access_id, $2 client_id,
// $3 source_plan_id (NULL = an event that named no plan: every plan of the person,
// the pre-2026-12 whole-person behaviour). Day passes are never paused: they are a
// time-boxed group link, not a seat, and run out on their own.
const PLAN_MATCH_SQL =
  `($3::text IS NULL OR (mas.source_type = 'plan' AND mas.source_plan_id = $3::text))`;
const PAUSABLE_SQL =
  `mas.status = 'active' AND mas.source_type <> 'day_pass' AND ${PLAN_MATCH_SQL}`;
// A resume restores the plan's paused rows, and its rows a location lapse turned off
// once that location is back on (the reactivation held them because the payment had
// failed — see location-lapse.js reactivateLocationMembers). A row still under a live
// lapse, or one that failed for any other reason (an exhausted grant), stays as it is.
const RESTORABLE_SQL =
  `mas.status = 'failed' AND mas.source_type <> 'day_pass' AND ${PLAN_MATCH_SQL}
   AND (mas.failure_reason = '${PLAN_PAUSE_REASON}'
        OR (mas.failure_reason = '${LOCATION_LAPSE_REASON}' AND EXISTS (
              SELECT 1 FROM plan_mappings lpm
                JOIN billing_subscriptions lbs ON lbs.location_id = lpm.location_id AND lbs.status = 'active'
               WHERE lpm.id = mas.mapping_id)))`;

class StandardAdapter {

  /**
   * Resolves member identity and acquires the in_flight lock atomically.
   *
   * GRANT path (hardwarePlatform provided):
   *   UPSERT member_master (PII) → FOR UPDATE NOWAIT lock on member_access →
   *   UPSERT member_access status='in_flight' → increment events_received
   *   Returns: { memberId } where memberId = member_access.id
   *
   * REVOKE path (hardwarePlatform = null):
   *   SELECT member_access JOIN member_master → FOR UPDATE NOWAIT lock →
   *   UPDATE status='in_flight' → increment events_received
   *   Returns: { memberId, hardwareUserId, hardwarePlatform, roleAssignmentIds[] }
   *   Returns null if no member_access record exists (caller must skip — not an error).
   *
   * Throws IN_FLIGHT_LOCK if Postgres 55P03 lock-not-available (FOR UPDATE NOWAIT contention).
   *
   * @param {string} tenantId
   * @param {Object} event             standard event (platformMemberId, sourcePlatform)
   * @param {string|null} hardwarePlatform  null for revoke path
   * @param {string|null} [_unused]    legacy planMappingId parameter — ignored after S-11
   *                                   (lock is now per-(person × client) per DR-046)
   * @returns {Object|null}
   */
  async resolveAndLock(tenantId, event, hardwarePlatform, _unused) {
    const dbClient = await db.getClient();
    try {
      await dbClient.query('BEGIN');

      let memberId, memberMasterId, hardwareUserId, resolvedPlatform, roleAssignmentIds = [];

      if (hardwarePlatform !== null) {
        // GRANT path
        // S-11/DR-046: member_access is per-(person × client). plan_mapping_id is no
        // longer on this table — per-plan state lives on member_access_sources.

        // Step 1: UPSERT person record (PII anchor) — write email/name from event when present
        const masterResult = await dbClient.query(
          `INSERT INTO member_master (client_id, source_platform, platform_member_id, email, display_name, source_tag)
           VALUES ($1, $2, $3, $4, $5, 'accesssync')
           ON CONFLICT (client_id, source_platform, platform_member_id) DO UPDATE
             SET email        = COALESCE(EXCLUDED.email, member_master.email),
                 display_name = COALESCE(EXCLUDED.display_name, member_master.display_name),
                 updated_at   = NOW()
           RETURNING id`,
          [tenantId, event.sourcePlatform || 'wix', event.platformMemberId, event.email || null, event.name || null]
        );
        memberMasterId = masterResult.rows[0].id;

        // Step 2: Acquire row lock before UPSERT (Q-2: prevents deadlock on concurrent grant).
        // S-11: lock scope is per-(person × client). Two webhooks for the same person
        // serialize through this lock regardless of which plan triggered them.
        // 55P03 = lock_not_available — thrown by FOR UPDATE NOWAIT when row is already locked.
        // The prior row (absent for a brand-new member) feeds the dropped-id log below.
        let priorAccess = null;
        try {
          const lockResult = await dbClient.query(
            `SELECT id, status, hardware_user_id FROM member_access
             WHERE member_master_id = $1 AND client_id = $2
             FOR UPDATE NOWAIT`,
            [memberMasterId, tenantId]
          );
          priorAccess = lockResult?.rows?.[0] || null;
        } catch (lockErr) {
          if (lockErr.code === '55P03') {
            const err = new Error(`in_flight lock active — concurrent modification rejected for member ${event.platformMemberId} (clientId=${tenantId})`);
            err.code = 'IN_FLIGHT_LOCK';
            throw err;
          }
          throw lockErr;
        }

        // Step 3: UPSERT access record — sets in_flight sentinel (Option B stall recovery).
        // plan_holder = true for primary members (event.planHolderId null means they are the holder).
        // S-11: ON CONFLICT key is now (member_master_id, client_id) per the new UNIQUE.
        //
        // A 'deleted' row (DR-044 finalize) keeps its hardware_user_id as lineage, but
        // finalize deleted that Kisi user. A re-purchase starts a new lifecycle, so the
        // dead id is dropped here; resolveIdentity then finds or creates a live user.
        // Without this its cache hit returned the dead id and assignRole failed with
        // Kisi 422 "assignee must exist" (2026-10-15: cancelled 21:15, re-bought 21:19,
        // all three grant jobs failed). The old id stays in member_access_log / logs, and
        // adapter.identity_dropped_after_finalize records it (DR-044 lineage).
        // In DO UPDATE, member_access.status is the pre-update value.
        const isPlanHolder = !event.planHolderId;
        const accessResult = await dbClient.query(
          `INSERT INTO member_access
             (member_master_id, client_id, source_platform, platform_member_id, status, plan_holder)
           VALUES ($1, $2, $3, $4, 'in_flight', $5)
           ON CONFLICT (member_master_id, client_id) DO UPDATE
             SET status = 'in_flight',
                 hardware_user_id = CASE WHEN member_access.status = 'deleted'
                                         THEN NULL ELSE member_access.hardware_user_id END,
                 updated_at = NOW()
           RETURNING id, hardware_user_id`,
          [memberMasterId, tenantId, event.sourcePlatform || 'wix', event.platformMemberId, isPlanHolder]
        );
        memberId = accessResult.rows[0].id;
        hardwareUserId = accessResult.rows[0].hardware_user_id;

        // Warn level on purpose: rare, and it must persist as the dead id's lineage record.
        if (priorAccess && priorAccess.status === 'deleted' && priorAccess.hardware_user_id) {
          log.warn('adapter.identity_dropped_after_finalize', {
            memberId, memberMasterId, tenantId,
            platformMemberId: event.platformMemberId,
            droppedHardwareUserId: priorAccess.hardware_user_id,
            stage: 'resolve', result: 'success',
          });
        }

      } else {
        // REVOKE path — revoke applies to ALL active access rows for this member.
        // A plan.cancelled event does not include a plan_mapping_id, so we look up
        // by member identity only and revoke every active access row.
        //
        // "Has something to act on" is read from the source rows, not only from the
        // access-row label: a paused member rolls up to 'inactive' (their sources are
        // 'failed' with the role still on them), and the old status-only filter made
        // their resume — and a cancel during the pause — find nobody and skip with no
        // alert (2026-10-19 review H3). 'deleted' is DR-044 terminal and never matches.
        const accessResult = await dbClient.query(
          `SELECT ma.id, ma.hardware_user_id, ma.hardware_platform, ma.status
           FROM member_access ma
           JOIN member_master mm ON mm.id = ma.member_master_id
           WHERE mm.client_id = $1
             AND mm.source_platform = $2
             AND mm.platform_member_id = $3
             AND ma.status <> 'deleted'
             AND (ma.status IN ('active', 'in_flight', 'removing')
                  OR EXISTS (
                    SELECT 1 FROM member_access_sources mas
                    WHERE mas.access_id = ma.id
                      AND (mas.status = 'active'
                           OR (mas.status = 'failed' AND mas.role_assignment_id IS NOT NULL))))`,
          [tenantId, event.sourcePlatform || 'wix', event.platformMemberId]
        );

        if (accessResult.rows.length === 0) {
          await dbClient.query('ROLLBACK');
          log.warn('adapter.no_identity', {
            platformMemberId: event.platformMemberId,
            stage: 'resolve', result: 'skipped',
          });
          return null;
        }

        // Use the first row as the primary access record (handles single-mapping case)
        memberId = accessResult.rows[0].id;
        hardwareUserId = accessResult.rows[0].hardware_user_id;
        resolvedPlatform = accessResult.rows[0].hardware_platform;

        // Acquire row lock then set in_flight
        try {
          await dbClient.query(
            `SELECT id FROM member_access WHERE id = $1 FOR UPDATE NOWAIT`,
            [memberId]
          );
        } catch (lockErr) {
          if (lockErr.code === '55P03') {
            const err = new Error(`in_flight lock active — concurrent modification rejected for member ${event.platformMemberId} (clientId=${tenantId})`);
            err.code = 'IN_FLIGHT_LOCK';
            throw err;
          }
          throw lockErr;
        }

        await dbClient.query(
          `UPDATE member_access SET status = 'in_flight', updated_at = NOW() WHERE id = $1`,
          [memberId]
        );

        // Role assignment IDs now live on member_access_sources
        const raResult = await dbClient.query(
          `SELECT role_assignment_id FROM member_access_sources
           WHERE access_id = $1 AND role_assignment_id IS NOT NULL`,
          [memberId]
        );
        roleAssignmentIds = raResult.rows.map(r => r.role_assignment_id);
      }

      await dbClient.query('COMMIT');

      // DIAG breadcrumb: routine lifecycle, so info level. EVENT_REGISTRY.json (persist:true)
      // still lands it in diagnostic_log for the trace timeline; it no longer counts as a
      // warning (it was ~60 "warnings" a day for House of Gains and kept the health card amber).
      log.info('adapter.resolve_and_lock.committed', {
        memberId, memberMasterId, tenantId,
        platformMemberId: event.platformMemberId,
        sourcePlatform: event.sourcePlatform || 'wix',
        hardwarePlatform: hardwarePlatform || null,
        path: hardwarePlatform !== null ? 'grant' : 'revoke',
        stage: 'resolve', result: 'committed',
      });

      // DIAG: re-query from a fresh connection to verify post-COMMIT visibility.
      try {
        const verify = await db.query(
          `SELECT id, member_master_id, status FROM member_access WHERE id = $1`,
          [memberId]
        );
        // Info when the row is visible after COMMIT (always, normally); warn only if it is missing.
        (verify.rowCount === 1 ? log.info : log.warn)('adapter.resolve_and_lock.post_commit_verify', {
          memberId, memberMasterId,
          verifyRowCount: verify.rowCount,
          verifyMemberMasterId: verify.rows[0]?.member_master_id || null,
          verifyStatus: verify.rows[0]?.status || null,
          stage: 'resolve', result: verify.rowCount === 1 ? 'verified' : 'missing',
        });
      } catch (verifyErr) {
        log.warn('adapter.resolve_and_lock.post_commit_verify_failed', { memberId }, verifyErr);
      }

      // Increment events_received — fault-tolerant (DR-024)
      this._incrementActivity(tenantId, 'events_received').catch(err =>
        log.warn('adapter.activity_update_failed', { field: 'events_received' }, err)
      );

      // Enrich trace_context with resolved memberId. Fire-and-forget.
      const _tid = getTraceId();
      if (_tid && memberId) setTraceContext(_tid, { clientId: tenantId, memberId });

      if (hardwarePlatform !== null) {
        return { memberId };
      } else {
        return { memberId, hardwareUserId, hardwarePlatform: resolvedPlatform, roleAssignmentIds };
      }

    } catch (err) {
      await dbClient.query('ROLLBACK');
      throw err;
    } finally {
      dbClient.release();
    }
  }

  /**
   * Resolves the hardware user ID for a member.
   * DB cache → hardwareAdapter.findUserByEmail → hardwareAdapter.createUser → cache to DB
   *
   * Called only on grant path, after resolveAndLock() returns memberId.
   * memberId here is member_access.id.
   *
   * OB-89 Gate 2 — when Layer 5 (hardware-adapter) throws INVALID_HARDWARE_REQUEST because
   * email is missing, this method catches it and runs the recovery ladder:
   *   (1) Wix Members API lookup by platformMemberId → pull loginEmail + name → retry.
   *   (2) DB cache — check member_master.email from a prior event → retry.
   *   (3) Park as member_access.status='pending_identity', return null.
   * Callers that receive null must treat the grant as parked (not failed).
   *
   * @param {string} memberId          member_access.id (UUID)
   * @param {string} email             fetched from Wix on-demand (not stored — data minimization)
   * @param {string} name
   * @param {string} hardwarePlatform  e.g. 'kisi'
   * @param {string} apiKey
   * @param {Object} opts
   * @param {boolean} [opts.force]     bypass DB cache (OB-80 stale ID purge)
   * @param {string}  [opts.tenantId]  client UUID — required for Gate 2 recovery via Wix Members API
   * @param {string}  [opts.platformMemberId]  Wix member ID — required for Gate 2 recovery
   * @param {string}  [opts.userPattern]  'invited' | 'managed' — DR-043
   * @returns {string|null}            hardware user ID, or null if parked as pending_identity
   */
  async resolveIdentity(memberId, email, name, hardwarePlatform, apiKey, opts = {}) {
    const { force = false, tenantId = null, platformMemberId = null } = opts;

    // DR-043: resolve per-tenant user pattern from connector_subscriptions.
    let userPattern = opts.userPattern || null;
    if (!userPattern && tenantId) {
      try {
        const patternRow = await db.query(
          `SELECT kisi_user_pattern FROM connector_subscriptions
            WHERE client_id = $1 AND status = 'active' LIMIT 1`,
          [tenantId]
        );
        userPattern = patternRow.rows[0]?.kisi_user_pattern || 'invited';
      } catch (_) {
        userPattern = 'invited';
      }
    }
    if (!userPattern) userPattern = 'invited';

    // 1. DB cache check — reads hardware_user_id from member_access (skipped when force=true).
    // The stored name rides along for the create fallback below.
    const cached = await db.query(
      `SELECT ma.hardware_user_id, mm.first_name, mm.last_name, mm.display_name
         FROM member_access ma LEFT JOIN member_master mm ON mm.id = ma.member_master_id
        WHERE ma.id = $1`,
      [memberId]
    );
    const priorHardwareUserId = cached.rows[0]?.hardware_user_id || null;
    if (!force && priorHardwareUserId) {
      log.info('adapter.identity_cache_hit', {
        memberId, clientId: tenantId, platformMemberId,
        stage: 'identity', result: 'success',
      });
      return priorHardwareUserId;
    }

    // Name is not an identity anchor (never used for matching) but it is sent to Kisi on
    // create so the dashboard shows the member's name instead of their email. Plan-order
    // webhooks often carry no buyer name, so fall back to the name already on member_master.
    if (!name || !String(name).trim()) {
      const stored = cached.rows[0] || {};
      name = [stored.first_name, stored.last_name].filter(Boolean).join(' ').trim()
        || (stored.display_name && String(stored.display_name).trim())
        || null;
    }

    // OB-89 Gate 2: wrap hardware calls — recover missing email if needed.
    // Email is the only identity anchor. If email is missing, run the recovery
    // ladder (Wix Members API → DB cache → park).
    let hardwareUserId;
    try {
      hardwareUserId = await this._callHardwareToResolveIdentity(
        hardwarePlatform, apiKey, email, name, { userPattern, clientId: tenantId }
      );
    } catch (err) {
      if (err.code === 'INVALID_HARDWARE_REQUEST' && err.missingFields?.includes('email')) {
        log.warn('adapter.identity.gate2_recovery_triggered', {
          memberId, platformMemberId, clientId: tenantId,
          missingFields: err.missingFields,
          stage: 'identity', result: 'retry',
        });
        const recovered = await this._recoverMissingEmail(memberId, tenantId, platformMemberId);
        if (recovered && recovered.email) {
          log.info('adapter.identity.gate2_recovered', {
            memberId, platformMemberId, clientId: tenantId,
            recoveredVia: recovered.source,
            stage: 'identity', result: 'success',
          });
          hardwareUserId = await this._callHardwareToResolveIdentity(
            hardwarePlatform, apiKey, recovered.email, recovered.name || name || null,
            { userPattern, clientId: tenantId }
          );
        } else {
          log.warn('adapter.identity.parked_pending_identity', {
            memberId, platformMemberId, clientId: tenantId,
            reason: 'email_unrecoverable',
            stage: 'identity', result: 'skipped',
          });
          await this._parkPendingIdentity(memberId, tenantId, err.missingFields);
          return null;
        }
      } else {
        throw err;
      }
    }

    const newHardwareUserId = String(hardwareUserId);

    // OB-80: Prior hardware_user_id changed — old source rows point at a dead Kisi user.
    // Purge by access_id (new schema has no member_id column on member_access_sources).
    if (priorHardwareUserId && priorHardwareUserId !== newHardwareUserId) {
      log.warn('adapter.identity_replaced', {
        memberId,
        priorHardwareUserId,
        newHardwareUserId,
      });
      // OB-201: defense-in-depth client_id filter (A9 hardening — client_id NOT NULL FK CASCADE).
      await db.query(
        `DELETE FROM member_access_sources WHERE access_id = $1 AND client_id = $2`,
        [memberId, tenantId]
      );
    }

    // Cache hardware user ID to member_access
    await db.query(
      `UPDATE member_access SET hardware_user_id = $1, updated_at = NOW() WHERE id = $2`,
      [newHardwareUserId, memberId]
    );

    return newHardwareUserId;
  }

  /**
   * Day pass (OB-98 / OB-251): a day-pass buyer never gets a hardware user, so
   * resolveIdentity is skipped — but the QR email still needs an address, and live
   * Wix order webhooks carry no buyer.email. Runs the OB-89 Gate 2 recovery ladder
   * for the email alone (Wix Members API → member_master cache) and parks the
   * member pending_identity when it is exhausted, exactly as resolveIdentity does.
   *
   * @returns {Promise<{email: string, name?: string, source: string}|null>}
   */
  async resolveEmailOnly(memberId, tenantId, platformMemberId, eventEmail = null) {
    if (eventEmail) return { email: eventEmail, source: 'event' };
    const recovered = await this._recoverMissingEmail(memberId, tenantId, platformMemberId);
    if (recovered && recovered.email) {
      log.info('adapter.identity.gate2_recovered', {
        memberId, platformMemberId, clientId: tenantId,
        recoveredVia: recovered.source,
        stage: 'identity', result: 'success',
      });
      return recovered;
    }
    log.warn('adapter.identity.parked_pending_identity', {
      memberId, platformMemberId, clientId: tenantId,
      reason: 'email_unrecoverable',
      stage: 'identity', result: 'skipped',
    });
    await this._parkPendingIdentity(memberId, tenantId, ['email']);
    return null;
  }

  /**
   * Day pass claim — the cross-job mutex. Wix fires orderUpdated / orderPurchased /
   * orderStarted for one purchase within ~500 ms and the worker runs 20 jobs wide;
   * resolveAndLock's row lock is released at COMMIT, so nothing else serializes the
   * Kisi round-trip. The A9 UNIQUE on member_access_sources does: exactly one job's
   * INSERT lands per (member × plan × group), and only that job creates the group
   * link. Losers get [] and just recompute the rollup. `sourcePlanId` here is the CLAIM
   * KEY — product#order#unit for an order-bearing purchase — so Wix's echoes of one
   * order share a key (one code) while a second purchase of the same pass does not
   * (a new code: the buyer paid for it). The row starts
   * 'pending_hardware' and completeGrant's ON CONFLICT upsert flips it 'active' with
   * the link id + valid_until.
   *
   * @returns {Promise<Array>} the subset of `mappings` this job now owns
   */
  async claimDayPassSources(memberId, tenantId, mappings, sourcePlanId) {
    const claimed = [];
    for (const mapping of mappings || []) {
      if (!mapping.hardwareGroupId) continue;
      const res = await db.query(
        `INSERT INTO member_access_sources
           (client_id, access_id, source_type, source_plan_id, hardware_group_id, mapping_id, status)
         VALUES ($1, $2, 'day_pass', $3, $4, $5, 'pending_hardware')
         ON CONFLICT (client_id, access_id, source_type, source_plan_id, hardware_group_id) DO NOTHING
         RETURNING id`,
        [tenantId, memberId, sourcePlanId || null, mapping.hardwareGroupId, mapping.mappingId || null]
      );
      if (res.rows && res.rows.length > 0) claimed.push(mapping);
    }
    return claimed;
  }

  /**
   * Day pass — drop the claim rows for mappings whose link creation failed, so the
   * next attempt (retry or re-purchase) can claim again. Only ever touches
   * 'pending_hardware' day_pass rows — an active pass is never released here.
   */
  async releaseDayPassClaims(memberId, tenantId, mappings, sourcePlanId) {
    const groupIds = (mappings || []).map(m => m.hardwareGroupId).filter(Boolean);
    if (groupIds.length === 0) return 0;
    const res = await db.query(
      `DELETE FROM member_access_sources
       WHERE client_id = $1
         AND access_id = $2
         AND source_type = 'day_pass'
         AND COALESCE(source_plan_id, '') = COALESCE($3, '')
         AND hardware_group_id = ANY($4::text[])
         AND status = 'pending_hardware'`,
      [tenantId, memberId, sourcePlanId || null, groupIds]
    );
    return (res && res.rowCount) || 0;
  }

  /**
   * Records a successful grant:
   * - INSERTs member_billing row (idempotent on wix_order_id + cycle_index)
   * - INSERTs member_access_sources rows (access_id→billing_id link, role_assignment_id, valid_until RI-03)
   * - UPDATEs member_access.status = 'active'
   *
   * Called after hardware role assignments succeed.
   *
   * @param {string} memberId   member_access.id
   * @param {string} tenantId
   * @param {Array}  assignments  [{
   *   mappingId, roleAssignmentId, hardwareGroupId, sourcePlanId, sourceType,
   *   planEndDate,       — RI-03: written to valid_until (null = permanent)
   *   wixOrderId, wixSubscriptionId, cycleIndex, planId, planName,
   *   effectiveStart, effectiveEnd, billingSnapshot
   * }]
   */
  // billingSnapshot is shared across all assignments in a single grant (one webhook = one
  // Wix order, even if it maps to multiple hardware groups). Callers extract it once via
  // extractBillingSnapshot(standardEvent.rawPayload) and pass it here. Per-assignment
  // override via assignment.billingSnapshot is still respected for reconcile-side calls
  // that pass a different snapshot per row.
  async completeGrant(memberId, tenantId, assignments, sharedBillingSnapshot = null) {
    // Write hardware_platform from first assignment so the revoke path can read it back.
    const resolvedHardwarePlatform = assignments[0]?.hardwarePlatform || null;
    // Wix's own currentCycle.index, carried on every assignment since grant-revoke.js —
    // lets an operator tell a first purchase from a recurring auto-renewal at a glance.
    const resolvedCycleIndex = assignments[0]?.cycleIndex || null;

    // DIAG breadcrumb: routine lifecycle, info level (persisted via EVENT_REGISTRY.json).
    log.info('adapter.complete_grant.entry', {
      memberId, tenantId,
      assignmentCount: assignments.length,
      hardwarePlatform: resolvedHardwarePlatform,
      cycleIndex: resolvedCycleIndex,
      isRenewal: resolvedCycleIndex != null ? resolvedCycleIndex > 1 : null,
      stage: 'grant', result: 'start',
    });

    const memberMasterId = await this._resolveMasterForGrant(memberId, tenantId);

    for (const assignment of assignments) {
      const { sourcePlanId, wixOrderId, billingSnapshot } = assignment;

      // Snapshot resolution: per-assignment billingSnapshot wins (used by reconcile, which
      // builds one per row from the REST list). Falls back to sharedBillingSnapshot extracted
      // once from the webhook payload by the caller (queue-worker). Without this fallback,
      // every webhook-created billing row landed with snapshot=null because grant-revoke.js
      // never populated assignment.billingSnapshot — the snapshot was silently dropped at the
      // function boundary.
      const snapshotToWrite = billingSnapshot || sharedBillingSnapshot;

      let billingId = null;
      // DR-051 — the authoritative current holder_seated for this (holder × plan), captured
      // from the billing write's RETURNING so the seat guard below needs no extra query on
      // the common path. Stays null when there is no billing INSERT for this assignment
      // (e.g. holder-claim-slot's synthetic grant has no wix order) → guard falls back to a
      // direct read. undefined (older mocks / pre-migration rows) is treated as "not false".
      let holderSeatedCurrent = null;
      if (wixOrderId) {
        ({ billingId, holderSeatedCurrent } =
          await this._writeBillingCycle(memberMasterId, tenantId, assignment, snapshotToWrite));
      }

      holderSeatedCurrent =
        await this._resolveHolderSeated(holderSeatedCurrent, memberMasterId, sourcePlanId, assignment.seatOrderIds);
      const seatSuppressed = holderSeatedCurrent === false;
      if (seatSuppressed) {
        log.info('adapter.complete_grant.seat_suppressed_holder_released', {
          memberId, memberMasterId, sourcePlanId, tenantId,
        });
      }

      if (!seatSuppressed) {
        await this._upsertSourceRow(memberId, tenantId, assignment, billingId);
      }
    }

    // S-11/DR-046: member_access.status is the rollup of source-row state.
    // provisioned_at stamps the first time we saw any successful hardware
    // call land for this person.
    await this.rollupAccessStatus(memberId, {
      stampProvisioned: true,
      hardwarePlatform: resolvedHardwarePlatform,
    });

    // grants_completed means "door opened", not "job ran". Wix fires 3-4 purchase webhooks and
    // every one reaches here; only the job that actually called the door system counts (the
    // dashboard showed 56 grants on a day with 30 — 2026-10-02). grant-revoke.js marks reused
    // assignments hardwareCallMade:false; anything unmarked (day pass, reconcile, pending_start)
    // keeps counting exactly as before.
    const allReused = assignments.length > 0 && assignments.every(a => a.hardwareCallMade === false);
    if (!allReused) {
      this._incrementActivity(tenantId, 'grants_completed').catch(err =>
        log.warn('adapter.activity_update_failed', { field: 'grants_completed' }, err)
      );
    }

    this._maybeFireFirstGrantEmail(tenantId, memberId).catch(err =>
      log.warn('adapter.first_grant_email_failed', {}, err)
    );
  }

  /**
   * completeGrant step 1 — resolve member_master_id for the access row, with
   * the CASCADE-delete diagnostics. Fails loud (MEMBER_ACCESS_GONE) so BullMQ
   * dead-letters the job rather than writing null into member_billing.
   *
   * @returns {Promise<string>} member_master_id
   */
  async _resolveMasterForGrant(memberId, tenantId) {
    // Resolve member_master_id once for member_billing rows.
    // DIAG: select more columns + count so we can tell whether the row exists at all
    // vs exists with a null FK.
    const masterRow = await db.query(
      `SELECT id, member_master_id, status, created_at, updated_at
       FROM member_access WHERE id = $1`,
      [memberId]
    );
    const memberMasterId = masterRow.rows[0]?.member_master_id;

    // Info when the master row is found; warn only if it is missing (a real anomaly).
    (masterRow.rowCount === 1 ? log.info : log.warn)('adapter.complete_grant.lookup', {
      memberId, tenantId,
      lookupRowCount: masterRow.rowCount,
      lookupMemberMasterId: memberMasterId || null,
      lookupStatus: masterRow.rows[0]?.status || null,
      lookupCreatedAt: masterRow.rows[0]?.created_at || null,
      lookupUpdatedAt: masterRow.rows[0]?.updated_at || null,
      stage: 'grant', result: masterRow.rowCount === 1 ? 'lookup_ok' : 'lookup_missing',
    });

    // DIAG: if row missing, ALSO query for any member_access rows in the last 60s for
    // this tenant — to see if a sibling row exists that we should have used.
    // S-11: post-DR-046 there should be exactly one member_access row per (person, client),
    // so a "missing" lookup means the row was CASCADE-deleted mid-grant, not that we picked
    // the wrong sibling.
    if (masterRow.rowCount === 0) {
      try {
        const siblings = await db.query(
          `SELECT ma.id, ma.member_master_id, ma.status, ma.created_at,
                  mm.platform_member_id
           FROM member_access ma
           LEFT JOIN member_master mm ON mm.id = ma.member_master_id
           WHERE ma.client_id = $1 AND ma.created_at > NOW() - INTERVAL '60 seconds'
           ORDER BY ma.created_at DESC LIMIT 10`,
          [tenantId]
        );
        log.warn('adapter.complete_grant.recent_siblings', {
          memberId, tenantId,
          siblingCount: siblings.rowCount,
          siblings: siblings.rows.map(r => ({
            id: r.id, mmid: r.member_master_id, status: r.status,
            pmi: r.platform_member_id,
            createdAt: r.created_at,
          })),
        });
      } catch (siblingErr) {
        log.warn('adapter.complete_grant.sibling_lookup_failed', { memberId }, siblingErr);
      }
    }

    // member_access row is missing or member_master_id is null — fail loud.
    // This means the row was CASCADE-deleted (member_master removed mid-grant) or never
    // existed. Writing null into member_billing.member_master_id silently corrupts data;
    // throwing lets BullMQ dead-letter the job and surfaces the integrity break.
    if (!memberMasterId) {
      const err = new Error(`completeGrant: member_access row ${memberId} missing or has null member_master_id (likely CASCADE delete mid-grant)`);
      err.code = 'MEMBER_ACCESS_GONE';
      throw err;
    }
    return memberMasterId;
  }

  /**
   * completeGrant step 2 — member_billing cycle write for one assignment
   * (only called when the assignment carries a wixOrderId).
   * S-11/A10: UNIQUE is (client_id, wix_order_id, cycle_index) — multi-tenancy
   * hardening, no longer relies on Wix UUID global uniqueness.
   * Covers OB-242 (close prior cycles) + DR-051 (holder_seated carry-forward).
   *
   * @returns {Promise<{billingId: string|null, holderSeatedCurrent: boolean|null}>}
   */
  async _writeBillingCycle(memberMasterId, tenantId, assignment, snapshotToWrite) {
    const {
      sourcePlanId, wixOrderId, wixSubscriptionId, cycleIndex,
      planId, planName, effectiveStart, effectiveEnd,
    } = assignment;

    // plan_id (Wix plan UUID) — snapshot carries it; use as fallback so the
    // member_billing row records which plan this billing event belonged to.
    const planIdToWrite = planId || (snapshotToWrite && snapshotToWrite.orderId === wixOrderId
      ? (sourcePlanId || null) : sourcePlanId) || null;

    // OB-242 — multi-cycle transition. Must run BEFORE the INSERT below: the
    // partial UNIQUE index member_billing_one_active_per_subscription allows
    // at most one active row per (client_id, member_master_id, wix_subscription_id),
    // so inserting a new cycle as 'active' while the prior cycle is still
    // 'active' trips 23505 and dead-letters the grant job (trace 5ba96217).
    // Close prior cycles to 'completed' and stamp their effective_end with the
    // new cycle's effective_start so the invariant holds when the INSERT lands.
    // Idempotent: re-running with the same cycle is a no-op.
    const cycleN = cycleIndex || 1;
    if (wixSubscriptionId && cycleN > 1) {
      await db.query(
        `UPDATE member_billing
         SET status = 'completed',
             effective_end = COALESCE(effective_end, $4),
             updated_at = NOW()
         WHERE client_id = $1
           AND wix_subscription_id = $2
           AND cycle_index < $3
           AND status = 'active'`,
        [tenantId, wixSubscriptionId, cycleN, effectiveStart || null]
      );
    }

    // DR-051 — carry the holder_seated flag forward across renewal cycles.
    // A renewal INSERTs a BRAND-NEW cycle row, so the ON CONFLICT below never fires
    // and a bare DEFAULT true would silently re-seat a holder who used "Leave this
    // plan" on a prior cycle. Read the most recent prior cycle's flag for this
    // subscription and carry it into the new row. No prior cycle (fresh purchase /
    // new subscription id) → default true (auto-seat on purchase). Keyed on
    // wix_subscription_id so a genuine re-purchase (new subscription) starts seated.
    let holderSeatedToWrite = true;
    if (wixSubscriptionId && cycleN > 1) {
      const priorSeat = await db.query(
        `SELECT holder_seated FROM member_billing
         WHERE client_id = $1 AND wix_subscription_id = $2 AND cycle_index < $3
         ORDER BY cycle_index DESC LIMIT 1`,
        [tenantId, wixSubscriptionId, cycleN]
      );
      if (priorSeat.rows.length > 0) {
        holderSeatedToWrite = priorSeat.rows[0].holder_seated;
      }
    }

    const billingResult = await db.query(
      `INSERT INTO member_billing
         (member_master_id, client_id, wix_order_id, wix_subscription_id, cycle_index,
          plan_id, plan_name, effective_start, effective_end, status, holder_seated,
          billing_snapshot)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', $10, $11)
       ON CONFLICT (client_id, wix_order_id, cycle_index) DO UPDATE
         SET billing_snapshot   = COALESCE(EXCLUDED.billing_snapshot,   member_billing.billing_snapshot),
             plan_id            = COALESCE(EXCLUDED.plan_id,            member_billing.plan_id),
             plan_name          = COALESCE(EXCLUDED.plan_name,          member_billing.plan_name),
             wix_subscription_id= COALESCE(EXCLUDED.wix_subscription_id, member_billing.wix_subscription_id),
             effective_start    = COALESCE(EXCLUDED.effective_start,    member_billing.effective_start),
             effective_end      = COALESCE(EXCLUDED.effective_end,      member_billing.effective_end),
             updated_at         = NOW()
       RETURNING id, holder_seated`,
      // DR-051: holder_seated is $10 (deliberately BEFORE billing_snapshot so the
      // snapshot stays the last param). It is NOT in the ON CONFLICT SET — an idempotent
      // replay of the SAME cycle must preserve the stored value (which a Leave may have
      // flipped to false); only a genuinely new cycle row uses the carried-forward $10.
      // RETURNING surfaces the authoritative post-ON-CONFLICT value for the seat guard.
      [
        memberMasterId, tenantId, wixOrderId, wixSubscriptionId || null,
        cycleIndex || 1, planIdToWrite, planName || null,
        effectiveStart || null, effectiveEnd || null,
        holderSeatedToWrite,
        snapshotToWrite ? JSON.stringify(snapshotToWrite) : null,
      ]
    );
    // If DO NOTHING fired, fetch the existing row's id
    if (billingResult.rows.length > 0) {
      return {
        billingId: billingResult.rows[0].id,
        holderSeatedCurrent: billingResult.rows[0].holder_seated,
      };
    }
    const existing = await db.query(
      `SELECT id, holder_seated FROM member_billing
       WHERE client_id = $1 AND wix_order_id = $2 AND cycle_index = $3`,
      [tenantId, wixOrderId, cycleIndex || 1]
    );
    return {
      billingId: existing.rows[0]?.id || null,
      holderSeatedCurrent: existing.rows[0]?.holder_seated ?? null,
    };
  }

  /**
   * completeGrant step 3 — DR-051 durable leave guard. If this holder released
   * their OWN seat on this plan (member_billing.holder_seated=false), a renewal /
   * reconcile / sync grant must NOT recreate the seat. The billing write already
   * returned the authoritative flag post-ON-CONFLICT, so no extra query runs on
   * the common path. When there was no billing INSERT for this assignment
   * (holderSeatedCurrent still null — e.g. holder-claim-slot's synthetic grant
   * carries no wix order), fall back to a direct read. Sub-members have NO
   * member_billing row → the read returns nothing → stays null → seat provisions
   * normally. That absence is exactly what scopes this guard to holders. The
   * member_access rollup in completeGrant runs regardless, so other plans
   * holding seats on the door keep the person active.
   *
   * @returns {Promise<boolean|null>} resolved holder_seated value
   */
  async _resolveHolderSeated(holderSeatedCurrent, memberMasterId, sourcePlanId, seatOrderIds = null) {
    if (holderSeatedCurrent === null && memberMasterId && sourcePlanId) {
      // The nightly sweep's grant has no Wix order of its own but says which PAYING orders it is for. The flag belongs
      // to one order: the seat is released only if EVERY one of them says so. One order seated, or one with no billing
      // row yet (its webhook was lost), means a live paid seat — reading plan-wide would let an older released order
      // withhold access from a re-purchase (same rule as core/reconciliation.js#_planSeatReleased).
      const orderIds = Array.isArray(seatOrderIds) ? seatOrderIds.filter(Boolean) : [];
      if (orderIds.length) {
        for (const orderId of orderIds) {
          const r = await db.query(
            `SELECT holder_seated FROM member_billing
             WHERE member_master_id = $1 AND plan_id = $2 AND wix_order_id = $3
             ORDER BY cycle_index DESC LIMIT 1`,
            [memberMasterId, sourcePlanId, orderId]
          );
          if (!(r.rows.length > 0 && r.rows[0].holder_seated === false)) return null;
        }
        return false;
      }
      const seatFlag = await db.query(
        `SELECT holder_seated FROM member_billing
         WHERE member_master_id = $1 AND plan_id = $2
         ORDER BY cycle_index DESC LIMIT 1`,
        [memberMasterId, sourcePlanId]
      );
      return seatFlag.rows.length > 0 ? seatFlag.rows[0].holder_seated : null;
    }
    return holderSeatedCurrent;
  }


  /**
   * completeGrant step 4 — member_access_sources UPSERT for one assignment.
   * S-11/A9: client_id NOT NULL (multi-tenancy hardening). status='active'
   * since this row represents a successful grant; provisioned_at set NOW().
   * UNIQUE is (client_id, access_id, source_type, source_plan_id, hardware_group_id).
   */
  async _upsertSourceRow(memberId, tenantId, assignment, billingId) {
    const {
      mappingId, roleAssignmentId, hardwareGroupId, sourceType,
      planEndDate, effectiveStart,
    } = assignment;
    // Day passes are stored under their claim key (product#order#unit) so each paid
    // unit is its own row; everything else is stored under the plan id as before.
    const sourcePlanId = assignment.sourceKey || assignment.sourcePlanId;
    await db.query(
      `INSERT INTO member_access_sources
         (client_id, access_id, billing_id, source_type, source_plan_id, hardware_group_id,
          role_assignment_id, mapping_id, status, provisioned_at,
          effective_start, valid_until)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', NOW(), $9, $10)
       ON CONFLICT (client_id, access_id, source_type, source_plan_id, hardware_group_id) DO UPDATE
         SET role_assignment_id = EXCLUDED.role_assignment_id,
             billing_id = COALESCE(EXCLUDED.billing_id, member_access_sources.billing_id),
             status = 'active',
             failure_reason = NULL,
             provisioned_at = COALESCE(member_access_sources.provisioned_at, NOW()),
             effective_start = COALESCE(EXCLUDED.effective_start, member_access_sources.effective_start),
             valid_until = EXCLUDED.valid_until,
             updated_at = NOW()`,
      [
        tenantId, memberId, billingId || null, sourceType || 'plan',
        sourcePlanId || null, hardwareGroupId || null,
        roleAssignmentId || null, mappingId || null,
        effectiveStart || null, planEndDate || null,
      ]
    );
  }

  /**
   * S-11/DR-046 single source of truth for the member_access status rollup:
   * active if ≥1 source row is active, else inactive. Every status recompute
   * in L3 goes through here; reconciliation's set-based Pass 1 variant is
   * rollupAccessStatusByPlatformMember(). Exactly ONE query per call — P1
   * suites mock db.query by sequence position.
   *
   * @param {string} memberId  member_access.id
   * @param {Object} [opts]
   * @param {Object} [opts.dbClient]  transaction client (completeRevoke); defaults to pool
   * @param {boolean} [opts.stampProvisioned]  grant path: also stamps
   *        provisioned_at = COALESCE(provisioned_at, NOW()) and
   *        hardware_platform = COALESCE(hardware_platform, $2). Runs even when
   *        hardwarePlatform is null (provisioned_at still stamps — pre-refactor
   *        behavior preserved).
   * @param {string|null} [opts.hardwarePlatform]  only read when stampProvisioned
   */
  /**
   * DR-023 / DR-044 / DR-032: creates the 3-row draft for a sub-member —
   * member_master (PII anchor) + member_access (sub_master_id link,
   * status='pending_identity') + member_access_sources (status='draft').
   *
   * Deliberately NOT transactional — preserves pre-refactor semantics: the
   * caller's 23505 retry loop treats the member_master INSERT as the
   * collision point and regenerates the DR-029 suffix per attempt. Throws
   * raw pg errors so the caller's e.code === '23505' handling keeps working.
   * Known pre-existing nuance (candidate follow-up, do not "fix" silently):
   * a 23505 on the access or source INSERT leaves an orphan member_master row.
   *
   * Caller normalizes PII inputs (trim / lowercase email) before calling.
   *
   * @param {Object} p
   * @param {string} p.clientId
   * @param {string} p.sourcePlatform        holder's member_master.source_platform
   * @param {string} p.hardwarePlatform      holder's member_access.hardware_platform
   * @param {string} p.holderMasterId        holder's member_master.id → member_access.sub_master_id
   * @param {string} p.subPlatformMemberId   DR-029 '{holderId}###as{6hex}' (caller generates per attempt)
   * @param {string} p.firstName
   * @param {string} p.lastName
   * @param {string} p.email
   * @param {string} p.phone
   * @param {string} p.planMappingId
   * @param {string|null} p.sourcePlanId
   * @param {string|null} p.hardwareGroupId
   * @returns {Promise<{memberMasterId, platformMemberId, firstName, lastName,
   *                    email, phone, accessId, accessStatus}>}
   */
  async createSubMemberDraft({
    clientId, sourcePlatform, hardwarePlatform, holderMasterId,
    subPlatformMemberId, firstName, lastName, email, phone,
    planMappingId, sourcePlanId, hardwareGroupId,
  }) {
    // Row 1: PII anchor
    const masterResult = await db.query(
      `INSERT INTO member_master
         (client_id, source_platform, platform_member_id, first_name, last_name,
          email, phone, source_tag)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'accesssync')
       RETURNING id, platform_member_id, first_name, last_name, email, phone`,
      [clientId, sourcePlatform, subPlatformMemberId,
       firstName, lastName, email, phone]
    );
    // Row 2: access/role record (S-11: no plan_mapping_id column; status='pending_identity'
    // since no source row is active yet — submit flow flips this when grant lands)
    const accessResult = await db.query(
      `INSERT INTO member_access
         (member_master_id, client_id, source_platform, platform_member_id,
          hardware_platform, sub_master_id, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending_identity')
       RETURNING id, status`,
      [masterResult.rows[0].id, clientId, sourcePlatform,
       subPlatformMemberId, hardwarePlatform, holderMasterId]
    );
    // Row 3: source row in 'draft' status — per-plan state per DR-046
    await db.query(
      `INSERT INTO member_access_sources
         (client_id, access_id, source_type, source_plan_id, hardware_group_id,
          mapping_id, status)
       VALUES ($1, $2, 'plan', $3, $4, $5, 'draft')`,
      [clientId, accessResult.rows[0].id,
       sourcePlanId || null, hardwareGroupId || null,
       planMappingId]
    );

    return {
      memberMasterId:   masterResult.rows[0].id,
      platformMemberId: masterResult.rows[0].platform_member_id,
      firstName:        masterResult.rows[0].first_name,
      lastName:         masterResult.rows[0].last_name,
      email:            masterResult.rows[0].email,
      phone:            masterResult.rows[0].phone,
      accessId:         accessResult.rows[0].id,
      accessStatus:     accessResult.rows[0].status,
    };
  }

  /**
   * DR-023 / DR-032: PII edit for a DRAFT sub-member (pre-submit only — the
   * route enforces draft-only via its source-status check). Caller normalizes
   * inputs (trim / lowercase email) before calling.
   *
   * @param {string} memberMasterId  member_master.id
   * @param {Object} p               { firstName, lastName, email, phone }
   * @returns {Promise<Object>} the updated row { id, first_name, last_name, email, phone }
   */
  async updateSubMemberDraftPII(memberMasterId, { firstName, lastName, email, phone }) {
    const result = await db.query(
      `UPDATE member_master
       SET first_name = $1, last_name = $2, email = $3, phone = $4, updated_at = NOW()
       WHERE id = $5
       RETURNING id, first_name, last_name, email, phone`,
      [firstName, lastName, email, phone, memberMasterId]
    );
    return result.rows[0];
  }

  /**
   * DR-023 / DR-044: hard delete of a sub-member that never reached hardware —
   * the two pre-provisioning exits of the DR-044 state machine:
   *   draft            → includeSources: true  (explicit 'draft' source rows to clean)
   *   never-provisioned → includeSources: false (no explicit source cleanup —
   *                       pre-refactor behavior preserved verbatim)
   * The member_master DELETE is guarded: only removed when no other
   * member_access row still references it.
   *
   * @param {string} memberId        member_access.id (sub-member access row)
   * @param {string} memberMasterId  member_master.id (the sub's PII anchor)
   * @param {Object} [opts]
   * @param {boolean} [opts.includeSources]  also DELETE the member_access_sources rows first
   */
  async hardDeleteSubMember(memberId, memberMasterId, { includeSources = false } = {}) {
    if (includeSources) {
      await db.query('DELETE FROM member_access_sources WHERE access_id = $1', [memberId]);
    }
    await db.query('DELETE FROM member_access WHERE id = $1', [memberId]);
    await db.query(
      `DELETE FROM member_master WHERE id = $1
       AND NOT EXISTS (SELECT 1 FROM member_access WHERE member_master_id = $1)`,
      [memberMasterId]
    );
  }

  /**
   * DR-023 / DR-044: sub-member removal entry state. 'removing' is the
   * DR-044 state-machine entry written before the revoke job is queued;
   * OB-248 finalizeRevoke later flips 'removing' → 'deleted'.
   *
   * @param {string} memberId  member_access.id (sub-member access row)
   */
  async markSubMemberRemoving(memberId) {
    await db.query(
      `UPDATE member_access SET status = 'removing', updated_at = NOW() WHERE id = $1`,
      [memberId]
    );
  }

  /**
   * OB-20 / OB-257: location-lapse suspend for one member. Flips this member's
   * active source rows under the lapsed location's plan mappings to 'failed' —
   * the same suspended semantic as completeRevoke's payment.failed path: rows
   * preserved for fast recovery, invisible to the OB-240 retry probe (which
   * only selects pending_hardware/pending_start) — then recomputes the
   * member_access rollup. Location scoping via plan_mappings.location_id.
   * Sources at the member's OTHER locations are untouched; the rollup keeps
   * the member 'active' if any of those remain. The flipped rows are stamped
   * failure_reason = LOCATION_LAPSE_REASON so restoreMemberLocationSources
   * can find exactly these rows when the location is reactivated.
   *
   * @param {string} memberId    member_access.id
   * @param {string} tenantId    client UUID
   * @param {string} locationId  lapsed location UUID
   */
  async suspendMemberLocationSources(memberId, tenantId, locationId) {
    const dbClient = await db.getClient();
    try {
      await dbClient.query('BEGIN');
      await dbClient.query(
        `UPDATE member_access_sources mas
         SET status = 'failed', failure_reason = $4, updated_at = NOW()
         FROM plan_mappings pm
         WHERE mas.access_id = $1
           AND mas.client_id = $2
           AND mas.status = 'active'
           AND pm.id = mas.mapping_id
           AND pm.location_id = $3`,
        [memberId, tenantId, locationId, LOCATION_LAPSE_REASON]
      );
      await this.rollupAccessStatus(memberId, { dbClient });
      await dbClient.query('COMMIT');
    } catch (err) {
      await dbClient.query('ROLLBACK');
      throw err;
    } finally {
      dbClient.release();
    }
  }

  /**
   * Location reactivation for one member — the inverse of
   * suspendMemberLocationSources. Flips back to 'active' only the rows a lapse
   * of this location suspended ('failed' + failure_reason LOCATION_LAPSE_REASON),
   * clears the reason, then recomputes the member_access rollup. A payment.failed
   * suspend or an exhausted grant (also 'failed', no lapse reason) is left alone.
   *
   * @param {string} memberId    member_access.id
   * @param {string} tenantId    client UUID
   * @param {string} locationId  reactivated location UUID
   * @returns {Promise<number>}  source rows restored
   */
  async restoreMemberLocationSources(memberId, tenantId, locationId) {
    const dbClient = await db.getClient();
    try {
      await dbClient.query('BEGIN');
      const restored = await dbClient.query(
        `UPDATE member_access_sources mas
         SET status = 'active', failure_reason = NULL, updated_at = NOW()
         FROM plan_mappings pm
         WHERE mas.access_id = $1
           AND mas.client_id = $2
           AND mas.status = 'failed'
           AND mas.failure_reason = $4
           AND pm.id = mas.mapping_id
           AND pm.location_id = $3`,
        [memberId, tenantId, locationId, LOCATION_LAPSE_REASON]
      );
      await this.rollupAccessStatus(memberId, { dbClient });
      await dbClient.query('COMMIT');
      return restored.rowCount || 0;
    } catch (err) {
      await dbClient.query('ROLLBACK');
      throw err;
    } finally {
      dbClient.release();
    }
  }

  /**
   * DR-023 / OB-185 Pass 1: status rollup for one platform member, resolved
   * via member_master join — reconciliation does not hold access_id at the
   * point it calls this. Same rollup rule as rollupAccessStatus(); the join
   * key is the only difference. SQL moved verbatim from reconciliation.js.
   *
   * Phase 1 guard: the sweep must never overwrite a lifecycle state it does
   * not own. 'deleted' is DR-044 terminal (a sweep flipping it back to
   * 'inactive' re-opens a finalized sub-member); 'removing' is the DR-044
   * entry state a queued revoke/finalize depends on; 'in_flight' is a live
   * queue-worker lock (the job's own rollupAccessStatus() moves it on);
   * 'pending_identity' is the identity-recovery park. Those rows are skipped.
   * rollupAccessStatus() (the job's rollup) is deliberately NOT filtered —
   * completeGrant/completeRevoke must still move in_flight → active/inactive.
   *
   * @param {string} clientId
   * @param {string} platformMemberId  member_master.platform_member_id
   */
  async rollupAccessStatusByPlatformMember(clientId, platformMemberId) {
    await db.query(
      `UPDATE member_access ma
       SET status = CASE
                      WHEN EXISTS (
                        SELECT 1 FROM member_access_sources mas
                        WHERE mas.access_id = ma.id AND mas.status = 'active'
                      ) THEN 'active'
                      ELSE 'inactive'
                    END,
           updated_at = NOW()
       FROM member_master mm
       WHERE ma.member_master_id = mm.id
         AND ma.client_id = $1
         AND mm.platform_member_id = $2
         AND ma.status NOT IN ('deleted', 'removing', 'in_flight', 'pending_identity')`,
      [clientId, platformMemberId]
    );
  }

  async rollupAccessStatus(memberId, { dbClient = null, stampProvisioned = false, hardwarePlatform = null } = {}) {
    const q = dbClient || db;
    if (stampProvisioned) {
      await q.query(
        `UPDATE member_access
         SET status = CASE
                        WHEN EXISTS (
                          SELECT 1 FROM member_access_sources mas
                          WHERE mas.access_id = $1 AND mas.status = 'active'
                        ) THEN 'active'
                        ELSE 'inactive'
                      END,
             provisioned_at = COALESCE(provisioned_at, NOW()),
             hardware_platform = COALESCE(hardware_platform, $2),
             updated_at = NOW()
         WHERE id = $1`,
        [memberId, hardwarePlatform]
      );
    } else {
      await q.query(
        `UPDATE member_access
         SET status = CASE
                        WHEN EXISTS (
                          SELECT 1 FROM member_access_sources mas
                          WHERE mas.access_id = $1 AND mas.status = 'active'
                        ) THEN 'active'
                        ELSE 'inactive'
                      END,
             updated_at = NOW()
         WHERE id = $1`,
        [memberId]
      );
    }
  }

  /**
   * Fires the first-grant welcome email once per client (Sprint 5.5).
   * Uses clients.first_grant_sent flag — set atomically to prevent duplicate sends.
   * UNCHANGED from prior schema.
   */
  async _maybeFireFirstGrantEmail(tenantId, memberId) {
    const result = await db.query(
      `UPDATE clients
       SET first_grant_sent = true
       WHERE id = $1 AND first_grant_sent = false
       RETURNING name, notification_email`,
      [tenantId]
    );
    if (!result.rows.length) return;

    const { name: clientName, notification_email } = result.rows[0];
    const toEmail = notification_email || process.env.ACCESSSYNC_OWNER_NOTIFICATION_EMAIL;
    if (!toEmail) {
      log.info('adapter.first_grant_no_email', { clientName });
      return;
    }

    try {
      const { Resend } = require('resend');
      const resend = new Resend(process.env.RESEND_API_KEY);
      const sendResult = await resend.emails.send({
        from:    process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev',
        to:      toEmail,
        subject: '[AccessSync] 🎉 First member access granted',
        text: [
          `AccessSync is working — ${new Date().toISOString()}`,
          '',
          `Client: ${clientName}`,
          '',
          'Your first member has been successfully provisioned in Kisi.',
          'Their door access is live. AccessSync is running.',
          '',
          'You can view member status and access history in the AccessSync dashboard.',
        ].join('\n'),
      });
      if (sendResult && sendResult.error) {
        log.error('adapter.first_grant_email_error', { toEmail, clientName, reason: sendResult.error.message || String(sendResult.error) });
        return;
      }
      log.info('adapter.first_grant_email_sent', { toEmail, clientName });
    } catch (err) {
      log.error('adapter.first_grant_email_error', {}, err);
    }
  }

  /**
   * What a pause or resume of one plan would do for this member, read before the Kisi
   * call so the hardware step runs first (as every revoke does) and the DB write after.
   * One query.
   *
   *   pausable    — the plan's rows a pause would turn off
   *   restorable  — the plan's rows a resume would turn back on (RESTORABLE_SQL)
   *   otherActive — the member's OTHER active rows (another plan, a booking), never a day
   *                 pass. Kisi suspend is per user, not per door, so while one of these is
   *                 left the Kisi user stays on: a member still paying for something keeps
   *                 the door (rule 2). 0 when the event names no plan.
   *
   * @param {string} memberId   member_access.id
   * @param {string} tenantId
   * @param {string|null} planId  source_plan_id the Wix order is for (null = every plan)
   * @returns {Promise<{pausable:number, restorable:number, otherActive:number}>}
   */
  async planPauseState(memberId, tenantId, planId) {
    const r = await db.query(
      `SELECT COUNT(*) FILTER (WHERE ${PAUSABLE_SQL})   AS pausable,
              COUNT(*) FILTER (WHERE ${RESTORABLE_SQL}) AS restorable,
              COUNT(*) FILTER (WHERE mas.status = 'active' AND mas.source_type <> 'day_pass'
                                 AND NOT ${PLAN_MATCH_SQL}) AS other_active
         FROM member_access_sources mas
        WHERE mas.access_id = $1 AND mas.client_id = $2`,
      [memberId, tenantId, planId || null]
    );
    const row = (r && r.rows && r.rows[0]) || {};
    return {
      pausable:    parseInt(row.pausable, 10)     || 0,
      restorable:  parseInt(row.restorable, 10)   || 0,
      otherActive: parseInt(row.other_active, 10) || 0,
    };
  }

  /**
   * True when the member has a row a Wix plan pause turned off. A grant that lands
   * while one exists (another plan bought, or the paused plan paying again in Wix) has
   * to turn the Kisi user back on, because the pause suspended the whole user.
   */
  async hasPausedSources(memberId, tenantId) {
    const r = await db.query(
      `SELECT 1 FROM member_access_sources
        WHERE access_id = $1 AND client_id = $2 AND status = 'failed' AND failure_reason = $3
        LIMIT 1`,
      [memberId, tenantId, PLAN_PAUSE_REASON]
    );
    return !!(r && r.rows && r.rows.length);
  }

  /**
   * Records a successful revoke — cleans up member_access_sources and sets member_access status.
   * Core Engine determines targetStatus from eventType; this layer never handles event type strings (DR-023).
   *
   * S-11/DR-046: member_access.status enum is 4 values (active/inactive/in_flight/pending_identity).
   * Caller's targetStatus values are translated:
   *   'inactive'   — plan.cancelled, booking.cancelled. Clears source rows. Access → 'inactive'.
   *   'active'     — payment.recovered (re-enable). The plan's paused rows (options.sourcePlanId)
   *                  flip back to active. Access → recomputed from sources.
   *   'disabled'   — payment.failed path (Kisi user suspended). The plan's active rows flip to
   *   'plan_paused'  'failed' / PLAN_PAUSE_REASON, kept for the resume. 'plan_paused' is the same
   *                  write when the member keeps another active plan (Kisi user left on).
   *                  Access → recomputed from sources.
   *                  The "disabled" semantic lives in source-row state + member_access_log.
   *   'deleted'    — member.deleted. Clears all source rows. Access → 'inactive'.
   *                  The "deleted" semantic lives in member_master soft-delete (DR-044) + log.
   *   'revoked'    — legacy alias for 'inactive'.
   *   'cancelled'  — legacy alias for never-provisioned early exit. Access → 'inactive'.
   *
   * DR-034: For clearing-state paths, removes source rows from member_access_sources.
   * Remaining-count check (before hardware removeRole call) is the caller's responsibility.
   *
   * @param {string} memberId   member_access.id
   * @param {string} tenantId
   * @param {string} targetStatus
   * @param {Object} [options]  { sourcePlanId, sourceType, hardwareGroupId }
   */
  // INCIDENT 2026-07-02: 'inactive' used to be in the clearSources list below, which
  // made this blanket-delete every member_access_sources row for the access_id on
  // every plan.cancelled/booking.cancelled revoke — not just the plan being cancelled.
  // grant-revoke.js's processRevoke() already deletes the correctly-scoped row(s) for
  // that specific plan (matched on source_plan_id, which wix-adapter.js populates
  // reliably for both plan and booking cancellations) before this function ever runs.
  // Re-deleting everything here was both redundant for a single-plan member and
  // destructive for a multi-plan member (e.g. a Couples + Family + Student holder —
  // cancelling one wiped all three). 'deleted' (member.deleted) and 'revoked'/
  // 'cancelled' (legacy/explicit full-teardown callers) are genuinely person-wide
  // events and keep the blanket delete; only queue-worker.js's plan/booking-cancel
  // path (targetStatus='inactive') relies on processRevoke's per-plan scoping instead.
  async completeRevoke(memberId, tenantId, targetStatus, options = {}) {
    const clearSources = targetStatus === 'revoked' ||
                         targetStatus === 'deleted'  || targetStatus === 'cancelled';
    const isSuspend    = targetStatus === 'disabled' || targetStatus === 'plan_paused';
    const isReactivate = targetStatus === 'active';
    const dbClient     = await db.getClient();

    try {
      await dbClient.query('BEGIN');

      if (clearSources) {
        if (options.sourcePlanId && options.hardwareGroupId) {
          // OB-201: defense-in-depth client_id filter (A9 hardening — client_id NOT NULL FK CASCADE).
          await dbClient.query(
            `DELETE FROM member_access_sources
             WHERE access_id = $1
               AND hardware_group_id = $2
               AND source_type = $3
               AND COALESCE(source_plan_id, '') = COALESCE($4, '')
               AND client_id = $5`,
            [memberId, options.hardwareGroupId, options.sourceType || 'plan', options.sourcePlanId, tenantId]
          );
        } else {
          // OB-201: defense-in-depth client_id filter (A9 hardening — client_id NOT NULL FK CASCADE).
          await dbClient.query(
            `DELETE FROM member_access_sources WHERE access_id = $1 AND client_id = $2`,
            [memberId, tenantId]
          );
        }
      } else if (isSuspend) {
        // A Wix plan pause (payment.failed). Only the paused plan's rows are turned off
        // (options.sourcePlanId; none named = every plan, the old whole-person behaviour).
        // Rows are kept, marked PLAN_PAUSE_REASON, so the resume of that plan restores
        // exactly them. The rollup then says 'inactive' only if nothing else is active.
        await dbClient.query(
          `UPDATE member_access_sources mas
           SET status = 'failed', failure_reason = '${PLAN_PAUSE_REASON}', updated_at = NOW()
           WHERE mas.access_id = $1 AND mas.client_id = $2 AND ${PAUSABLE_SQL}`,
          [memberId, tenantId, options.sourcePlanId || null]
        );
      } else if (isReactivate) {
        // A Wix plan resume (payment.recovered): that plan's paused rows come back (see
        // RESTORABLE_SQL). 'cancelled' / 'revoked' rows and rows failed for any other
        // reason stay as they are. failure_reason is cleared so a restored row can't carry
        // a stale reason into a later lapse or pause.
        await dbClient.query(
          `UPDATE member_access_sources mas
           SET status = 'active', failure_reason = NULL, updated_at = NOW()
           WHERE mas.access_id = $1 AND mas.client_id = $2 AND ${RESTORABLE_SQL}`,
          [memberId, tenantId, options.sourcePlanId || null]
        );
      }

      // S-11: access-row status = source-aggregate rollup.
      await this.rollupAccessStatus(memberId, { dbClient });

      await dbClient.query('COMMIT');
    } catch (err) {
      await dbClient.query('ROLLBACK');
      throw err;
    } finally {
      dbClient.release();
    }

    this._incrementActivity(tenantId, 'revokes_completed').catch(err =>
      log.warn('adapter.activity_update_failed', { field: 'revokes_completed' }, err)
    );
  }

  /**
   * True only when `self` and every row in `others` are sub-members (DR-029
   * `{holder}###as{suffix}` ids) of the SAME holder with the SAME non-empty email —
   * i.e. one person on several plans. Anything missing or different → false, so an
   * unknown identity keeps alerting.
   */
  _allSameSubMemberPerson(self, others) {
    const SUB = '###as';
    const holderOf = id => (typeof id === 'string' && id.includes(SUB) ? id.split(SUB)[0] : null);
    const emailOf  = e  => (typeof e === 'string' && e.trim() ? e.trim().toLowerCase() : null);
    const holder = holderOf(self && self.platform_member_id);
    const email  = emailOf(self && self.email);
    if (!holder || !email) return false;
    return others.every(r => holderOf(r.platform_member_id) === holder && emailOf(r.email) === email);
  }

  /**
   * OB-248: DR-044 finalize — delete Kisi user + NULL PII + mark access 'deleted'.
   *
   * Runs after completeRevoke succeeds and the access has rolled up to 'inactive'
   * (i.e. all sources cancelled, no active grants remain). Closes the loop on:
   *   - DR-044 sub-member soft-delete state machine (Brittany case): code wrote
   *     'removing' then expected 'deleted' + PII purge. Pre-OB-248 nothing ever
   *     flipped 'removing' → 'deleted'; access landed at 'inactive', PII intact.
   *   - The "email-on-re-add" silent failure: if we keep the Kisi user as an
   *     empty invited account, the next grant's findUserByEmail reuses it,
   *     skipping createUser, skipping the welcome email. Member never knows
   *     to install the Kisi app. Deleting on revoke means every re-grant
   *     triggers a fresh createUser → fresh Kisi welcome email.
   *
   * Three-layer DR-045 guard still applies (delegated to hardwareAdapter.deleteUser):
   *   Layer A — caller (grant-revoke) verifies source_tag='accesssync'
   *   Layer B — Kisi metadata ownership marker; refuses UNOWNED_USER / CLIENT_MISMATCH
   *   Layer C — refuses ELEVATED_ROLE_ATTACHED (admin/manager/owner roles)
   *
   * On guard refusal we DO NOT throw — we log + surface to config_alert_log
   * (operator sees it) + leave access at 'inactive' with PII intact. The user
   * is either not ours to delete or has elevated rights that must be reviewed
   * by an operator before they can be detached from AccessSync.
   *
   * Phase 1 guards (before deleteUser, before any member_access/member_master
   * write; same non-throwing refusal contract):
   *   Guard E — another non-deleted member_access row shares this Kisi user
   *             → reason 'shared_hardware_user', alert finalize_refused_shared_user.
   *   Guard D — the Kisi user still holds ≥1 role assignment after our revoke
   *             → reason 'user_has_other_assignments', alert
   *             finalize_refused_other_assignments. Lookup failure → logs
   *             assignment_check_failed and THROWS (fail closed, and retried —
   *             the one guard outcome that is not a refusal).
   *
   * On Kisi 404 (user already gone — operator manually deleted, or earlier
   * sweep already cleaned up) we treat as idempotent success and proceed
   * with the DB-side finalize.
   *
   * Idempotent on access already in 'deleted' state — early-exit.
   *
   * @param {string} memberId          member_access.id
   * @param {string} tenantId          client.id
   * @param {string} hardwarePlatform  resolved adapter key (e.g. 'kisi')
   * @param {string} apiKey            decrypted hardware API key
   * @param {string|number} hardwareUserId   Kisi user_id from member_access.hardware_user_id
   * @returns {Promise<{ finalized: boolean, reason: string }>}
   */
  async finalizeRevoke(memberId, tenantId, hardwarePlatform, apiKey, hardwareUserId) {
    // Re-check the post-completeRevoke status. If the access rolled up to 'active'
    // (other sources survived the revoke) or somehow ended elsewhere, do not finalize.
    const accessRow = await db.query(
      `SELECT ma.status, ma.hardware_user_id, ma.member_master_id, mm.source_tag,
              mm.email, mm.platform_member_id,
              EXISTS (SELECT 1 FROM member_access_sources pmas
                       WHERE pmas.access_id = ma.id AND pmas.status = 'failed'
                         AND pmas.failure_reason = $3) AS plan_paused_left
       FROM member_access ma
       JOIN member_master mm ON mm.id = ma.member_master_id
       WHERE ma.id = $1 AND ma.client_id = $2`,
      [memberId, tenantId, PLAN_PAUSE_REASON]
    );

    if (accessRow.rows.length === 0) {
      log.warn('adapter.finalize_revoke.access_missing', { memberId, tenantId });
      return { finalized: false, reason: 'access_missing' };
    }

    const { status, member_master_id, source_tag } = accessRow.rows[0];
    const selfIdentity = accessRow.rows[0];

    if (status === 'deleted') {
      // Idempotent — earlier finalize completed
      log.info('adapter.finalize_revoke.already_deleted', { memberId, tenantId });
      return { finalized: false, reason: 'already_deleted' };
    }

    if (status !== 'inactive') {
      log.info('adapter.finalize_revoke.access_still_active', {
        memberId, tenantId, currentStatus: status,
      });
      return { finalized: false, reason: 'access_still_active' };
    }

    // A member whose OTHER plan is paused in Wix (rows kept as PLAN_PAUSE_REASON) is not
    // gone: Wix will resume or end that plan. Deleting the Kisi user now would make the
    // resume re-enable a user that no longer exists. Kept as is; the caller suspends the
    // user instead (queue-worker), and the paused plan's own end removes everything.
    if (accessRow.rows[0].plan_paused_left === true) {
      log.info('adapter.finalize_revoke.kept_plan_paused', { memberId, tenantId });
      return { finalized: false, reason: 'plan_paused_remaining' };
    }

    if (source_tag !== 'accesssync') {
      // Layer A — AccessSync deletes only Kisi users it created (OB-125). Since the
      // 2026-10-26 fix this is the only check for member.deleted too: processRevoke
      // removes the doors and leaves the user delete to this method.
      log.warn('adapter.finalize_revoke.refused_foreign_source_tag', {
        memberId, tenantId, sourceTag: source_tag,
      });
      return { finalized: false, reason: 'foreign_source_tag' };
    }

    // ── Phase 1 guards E + D ────────────────────────────────────────────────
    // Evaluated after the status/source_tag checks and BEFORE deleteUser and
    // before any write to member_access / member_master. A refusal leaves the
    // member exactly as found (status stays 'inactive', PII intact, Kisi user
    // intact) and returns a non-throwing { finalized:false } — queue-worker
    // logs it as a skipped finalize. Only relevant when there IS a Kisi user
    // to delete; the no-hardware-user path below is unchanged.
    if (hardwareUserId) {
      // Guard E — shared Kisi user. Another live member_access row (any
      // client — a Kisi org can back more than one client) points at the same
      // Kisi user, e.g. a sub-member created with the holder's email. Deleting
      // the Kisi user would take that other person's door access with it.
      // A DB error here propagates (same as the status SELECT above) — nothing
      // has been deleted yet, so a BullMQ retry is safe.
      const sharedResult = await db.query(
        `SELECT ma.id, mm.email, mm.platform_member_id
         FROM member_access ma
         LEFT JOIN member_master mm ON mm.id = ma.member_master_id
         WHERE ma.hardware_user_id = $1
           AND ma.id <> $2
           AND COALESCE(ma.status, '') NOT IN ('deleted')
         LIMIT 10`,
        [String(hardwareUserId), memberId]
      );
      if (sharedResult.rows.length > 0) {
        // Same person, several plans: each plan is its own sub-member row under the
        // same holder with the same email, so they legitimately share one Kisi user.
        // The refusal below still stands (deleting would cut the other plans' access);
        // only the "check each person has their own account" alert is wrong for them.
        const samePerson = this._allSameSubMemberPerson(selfIdentity, sharedResult.rows);
        log.warn('adapter.finalize_revoke.refused_shared_user', {
          memberId, tenantId, hardwareUserId,
          otherAccessCount: sharedResult.rows.length,
          otherAccessIds: sharedResult.rows.map(r => r.id),
          samePerson,
        });
        if (!samePerson) {
          await this._alertOperatorFinalizeRefused(
            tenantId, memberId, hardwareUserId, 'shared_hardware_user',
            `kisi user shared with ${sharedResult.rows.length} other access row(s)`,
            { alertType: 'finalize_refused_shared_user' }
          );
        }
        return { finalized: false, reason: 'shared_hardware_user' };
      }

      // Guard D — the Kisi user still holds role assignment(s) after the
      // revoke removed ours: door access AccessSync did not add (or did not
      // just remove). Deleting the user would silently strip it. Any
      // assignment at all → refuse. The lookup failing (throw, or a non-array
      // answer) → fail closed, never delete on an unknown — and throw, so the
      // job retries. It used to return { finalized:false } and the job
      // completed: the Kisi user and PII stayed with no alert and nothing left
      // to try again (2026-10-26 audit). Thrown, queue-worker parks the member
      // 'removing' and BullMQ retries; a lookup that keeps failing
      // dead-letters to the Errors page and the operator email.
      let otherAssignments;
      try {
        otherAssignments = await hardwareAdapter.getRoleAssignmentsForUser(
          hardwarePlatform, apiKey, hardwareUserId
        );
        if (!Array.isArray(otherAssignments)) {
          throw new Error(`role-assignment lookup returned ${typeof otherAssignments}, expected array`);
        }
      } catch (lookupErr) {
        log.warn('adapter.finalize_revoke.assignment_check_failed', {
          memberId, tenantId, hardwareUserId,
          statusCode: lookupErr.statusCode || null,
          errorMessage: lookupErr.message || null,
        });
        throw lookupErr;
      }
      if (otherAssignments.length > 0) {
        log.warn('adapter.finalize_revoke.refused_other_assignments', {
          memberId, tenantId, hardwareUserId,
          assignmentCount: otherAssignments.length,
        });
        await this._alertOperatorFinalizeRefused(
          tenantId, memberId, hardwareUserId, 'other_assignments',
          `kisi user still holds ${otherAssignments.length} role assignment(s)`,
          { alertType: 'finalize_refused_other_assignments' }
        );
        return { finalized: false, reason: 'user_has_other_assignments' };
      }
    }

    // Attempt Kisi user delete (DR-045 Layers B + C live inside hardwareAdapter.deleteUser)
    let kisiDeleteResult = 'attempted';
    if (hardwareUserId) {
      log.info('adapter.finalize_revoke.delete_kisi_user_start', {
        memberId, tenantId, hardwareUserId,
      });
      try {
        await hardwareAdapter.deleteUser(hardwarePlatform, apiKey, hardwareUserId, { clientId: tenantId });
        kisiDeleteResult = 'deleted';
      } catch (err) {
        // DR-045 guard refusals — surface to operator, leave PII intact, no throw
        if (err.code === 'UNOWNED_USER') {
          log.warn('adapter.finalize_revoke.refused_unowned', {
            memberId, tenantId, hardwareUserId,
          });
          await this._alertOperatorFinalizeRefused(tenantId, memberId, hardwareUserId, 'unowned_user', err.message);
          return { finalized: false, reason: 'kisi_refused_unowned' };
        }
        if (err.code === 'CLIENT_MISMATCH') {
          log.warn('adapter.finalize_revoke.refused_cross_tenant', {
            memberId, tenantId, hardwareUserId,
            ownerClientId: err.ownerClientId, requestingClientId: err.requestingClientId,
          });
          await this._alertOperatorFinalizeRefused(tenantId, memberId, hardwareUserId, 'client_mismatch', err.message);
          return { finalized: false, reason: 'kisi_refused_cross_tenant' };
        }
        if (err.code === 'ELEVATED_ROLE_ATTACHED') {
          log.warn('adapter.finalize_revoke.refused_elevated', {
            memberId, tenantId, hardwareUserId,
            elevatedAssignments: err.elevatedAssignments || [],
          });
          await this._alertOperatorFinalizeRefused(tenantId, memberId, hardwareUserId, 'elevated_role', err.message);
          return { finalized: false, reason: 'kisi_refused_elevated' };
        }
        // Any other error (network, 5xx, transient) — bubble up so BullMQ retries
        log.error('adapter.finalize_revoke.kisi_delete_failed', {
          memberId, tenantId, hardwareUserId, statusCode: err.statusCode || null,
        }, err);
        throw err;
      }
    } else {
      // No Kisi user to delete (member never had one). Still finalize DB-side.
      kisiDeleteResult = 'no_hardware_user';
      log.info('adapter.finalize_revoke.no_hardware_user', { memberId, tenantId });
    }

    // DB finalize — atomic transaction
    const dbClient = await db.getClient();
    try {
      await dbClient.query('BEGIN');

      await dbClient.query(
        `UPDATE member_access SET status = 'deleted', updated_at = NOW() WHERE id = $1`,
        [memberId]
      );

      await dbClient.query(
        `UPDATE member_master
         SET email = NULL,
             first_name = NULL,
             last_name = NULL,
             display_name = NULL,
             phone = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [member_master_id]
      );

      await dbClient.query('COMMIT');
    } catch (dbErr) {
      await dbClient.query('ROLLBACK');
      log.error('adapter.finalize_revoke.db_finalize_failed', { memberId, tenantId }, dbErr);
      throw dbErr;
    } finally {
      dbClient.release();
    }

    log.info('adapter.finalize_revoke.complete', {
      memberId, tenantId, hardwareUserId: hardwareUserId || null,
      kisiDeleteResult,
    });
    return { finalized: true, reason: 'ok' };
  }

  /**
   * OB-248 helper — write a config_alert_log row so the operator dashboard
   * surfaces a Kisi delete refusal. Non-throwing; failure to log alert must
   * never crash the finalize.
   *
   * opts.alertType overrides the default `finalize_revoke_refused_<reason>`
   * alert_type (Phase 1 guards D/E use the exact types the operator-email
   * copy keys on). hardware_ref is capped at the column's 255 chars so a long
   * message can't make the best-effort INSERT fail silently.
   */
  async _alertOperatorFinalizeRefused(clientId, memberId, hardwareUserId, reason, message, opts = {}) {
    try {
      // Inside the try: the actor lookup must not be able to turn a guard
      // refusal into a thrown finalize either.
      const _actor = getActor() || {};
      await db.query(
        `INSERT INTO config_alert_log
           (client_id, alert_type, hardware_ref, trace_id, actor_type, actor_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          clientId,
          opts.alertType || `finalize_revoke_refused_${reason}`,
          `member_id=${memberId} kisi_user_id=${hardwareUserId} reason=${reason} message=${message}`.slice(0, 255),
          getTraceId() || null,
          _actor.type || 'system',
          _actor.id || 'standard-adapter',
        ]
      );
    } catch (_) {
      // Best-effort
    }
  }

  /**
   * DR-056 — the Layer 3 half of the login-email swap. Core Engine (core/login-email-swap.js)
   * decides and talks to the door system; every write to member_master / member_access /
   * member_access_sources stays here (DR-023).
   *
   * One transaction: the source rows' role-assignment ids, the cached door-system user id,
   * the stored email, and the 'login_email_swapped' audit row (which is also what the
   * one-swap-per-30-days check reads). All of it commits or none of it does.
   *
   * @param {Object}   p
   * @param {string}   p.accessId          member_access.id
   * @param {string}   p.memberMasterId    member_master.id
   * @param {string}   p.tenantId
   * @param {string}   p.newEmail          the member's new login email (as Wix spells it)
   * @param {string}   p.newHardwareUserId the replacement door-system user id
   * @param {Array}    p.sourceMoves       [{ sourceIds: string[], roleAssignmentId: string }]
   * @param {string}   p.auditEventType    audit row event_type
   */
  async completeLoginEmailSwap({ accessId, memberMasterId, tenantId, newEmail, newHardwareUserId, sourceMoves, auditEventType }) {
    const dbClient = await db.getClient();
    try {
      await dbClient.query('BEGIN');
      for (const move of sourceMoves || []) {
        await dbClient.query(
          `UPDATE member_access_sources SET role_assignment_id = $1, updated_at = NOW()
            WHERE id = ANY($2::uuid[]) AND client_id = $3`,
          [move.roleAssignmentId, move.sourceIds, tenantId]
        );
      }
      await dbClient.query(
        `UPDATE member_access SET hardware_user_id = $1, updated_at = NOW() WHERE id = $2 AND client_id = $3`,
        [String(newHardwareUserId), accessId, tenantId]
      );
      await dbClient.query(
        `UPDATE member_master SET email = $1, updated_at = NOW() WHERE id = $2 AND client_id = $3`,
        [newEmail, memberMasterId, tenantId]
      );
      const actor = getActor() || {};
      await dbClient.query(
        `INSERT INTO member_access_log (member_id, client_id, event_type, credential_type, trace_id, actor_type, actor_id)
         VALUES ($1, $2, $3, 'kisi_user', $4, $5, $6)`,
        [accessId, tenantId, auditEventType, getTraceId() || null, actor.type || 'system', actor.id || 'login-email-swap']
      );
      await dbClient.query('COMMIT');
    } catch (err) {
      await dbClient.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      dbClient.release();
    }
  }

  /**
   * DR-056 — store a changed login email when there is no door-system user to swap
   * (day-pass-only or parked member, or the door system already shows the new email),
   * so the next grant creates the user on the new address.
   */
  async storeLoginEmail(memberMasterId, tenantId, email) {
    await db.query(
      `UPDATE member_master SET email = $1, updated_at = NOW() WHERE id = $2 AND client_id = $3`,
      [email, memberMasterId, tenantId]
    );
  }

  /**
   * Releases the in_flight lock on error.
   * Sets member_access.status to a valid post-S-11 value: the source rollup
   * ('active' / 'inactive'), or 'pending_identity'.
   * Increments errors_count in client_activity_summary (always, since this is the error path).
   *
   * S-11/DR-046: member_access.status enum collapsed to 4 values
   * (active/inactive/in_flight/pending_identity). Per-plan parking states moved to source rows.
   *
   *   - 'failed' (legacy)         → access row recomputed from its source rows (rollupAccessStatus).
   *                                 Per-plan failure recorded on the source row by callers.
   *   - 'pending_identity'        → preserved (access-row-level state per spec).
   *   - 'removing'                → the rollup with 'removing' in place of 'inactive': a revoke
   *                                 whose finalizeRevoke threw stays findable for its retry
   *                                 (queue-worker Step 4); an active source still means 'active'.
   *   - 'pending_hardware' (legacy) / 'pending_start' (legacy) → callers MUST use the new
   *                                 parkPendingHardware / parkPendingStart methods which write
   *                                 source rows. If passed here, we translate to 'inactive'
   *                                 and warn so the caller is migrated.
   *
   * Never throws — error handling in the error path must be bulletproof.
   *
   * @param {string} memberId   member_access.id
   * @param {string} tenantId
   * @param {string} lockStatus  one of: 'failed' (default) | 'pending_identity' | 'removing'
   * @param {Object} [_options]  legacy { planId } — ignored after S-11 (use parkPending* instead)
   */
  async releaseLock(memberId, tenantId, lockStatus = 'failed', _options = {}) {
    let resolvedStatus;
    switch (lockStatus) {
      case 'pending_identity':
        resolvedStatus = 'pending_identity';
        break;
      case 'removing':
        // queue-worker: the revoke committed but finalizeRevoke threw. The rollup would
        // say 'inactive' — which the revoke retry's lookup cannot see. 'removing' (DR-044:
        // removal under way) it can, and the reconcile sweep's rollup leaves it alone.
        // Still the rollup, though: finalize can throw before its own status check (the
        // API-key lookup, its status SELECT), and a partial cancel — another plan still
        // paying — must stay 'active', not be hidden as 'removing' (SAGE review 2026-10-26).
        resolvedStatus = 'removing';
        break;
      case 'pending_hardware':
      case 'pending_start':
        // Callers passing these legacy values are not yet migrated — translate to 'inactive'
        // and warn. After S-11 this branch should never be hit; if it is, the caller is
        // bypassing parkPendingHardware / parkPendingStart and needs migration.
        log.warn('adapter.release_lock.legacy_status_translated', {
          memberId, tenantId, requestedStatus: lockStatus, resolvedStatus: 'inactive',
          note: 'Caller should use parkPendingHardware / parkPendingStart for source-row state.',
        });
        resolvedStatus = 'inactive';
        break;
      case 'failed':
      default:
        // 'failed' is no longer a valid access-row status post-S-11.
        // Failure is recorded on the source row; the access row is the source rollup —
        // computed, not assumed. This used to hard-set 'inactive': one Kisi timeout on
        // any job made an active, paying member look inactive, and every later cancel,
        // pause or resume (which look for active rows) skipped them with no alert
        // (2026-10-19 review H2). A member with an active source stays 'active'.
        resolvedStatus = null;
        break;
    }

    let release;
    if (resolvedStatus === null) {
      release = this.rollupAccessStatus(memberId);
    } else if (resolvedStatus === 'removing') {
      release = db.query(
        `UPDATE member_access
         SET status = CASE
                        WHEN EXISTS (
                          SELECT 1 FROM member_access_sources mas
                          WHERE mas.access_id = $1 AND mas.status = 'active'
                        ) THEN 'active'
                        ELSE 'removing'
                      END,
             updated_at = NOW()
         WHERE id = $1`,
        [memberId]
      );
    } else {
      release = db.query(
        `UPDATE member_access SET status = $1, updated_at = NOW() WHERE id = $2`,
        [resolvedStatus, memberId]
      );
    }
    await release.catch(err =>
      log.error('adapter.lock_release_failed', { memberId, resolvedStatus: resolvedStatus || 'rollup' }, err)
    );

    this._incrementActivity(tenantId, 'errors_count').catch(err =>
      log.warn('adapter.activity_update_failed', { field: 'errors_count' }, err)
    );
  }

  /**
   * DR-023 / OB-204: L3 owns all member_access writes. This primitive is the
   * entry point for stale-lock recovery — only reconciliation calls it.
   *
   * OB-202: stale in_flight locks older than `staleThresholdMinutes` are
   * flipped to 'recovery_pending' (transient retry state). The next
   * reconcile sweep picks up recovery_pending rows via _fetchActionableRecords
   * and re-attempts the grant. If recovery succeeds, the rollup CASE in
   * completeGrant/completeRevoke flips status to 'active'.
   *
   * @param {number} staleThresholdMinutes  How old an in_flight row must be to be considered stale.
   * @returns {Promise<number>}  Number of rows flipped to recovery_pending.
   */
  async releaseStaleLocks(staleThresholdMinutes) {
    const result = await db.query(
      `UPDATE member_access
       SET status = 'recovery_pending', updated_at = NOW()
       WHERE status = 'in_flight'
         AND updated_at < NOW() - INTERVAL '${staleThresholdMinutes} minutes'`
    );
    return result.rowCount || 0;
  }

  /**
   * DR-023 / OB-216: operator manual unlock — flips one stuck access row to
   * 'recovery_pending'. Row-level sibling of releaseStaleLocks(). Caller is
   * responsible for verifying current status ('in_flight') and client scope.
   *
   * @param {string} memberId  member_access.id
   */
  async markRecoveryPending(memberId) {
    await db.query(
      `UPDATE member_access SET status = 'recovery_pending', updated_at = NOW() WHERE id = $1`,
      [memberId]
    );
  }

  /**
   * DR-023 / OB-249: Pass 3 observational marker. Sets or clears
   * member_access.kisi_user_disappeared_observed_at (two-strike drift
   * detection). Deliberately does NOT touch updated_at — updated_at feeds
   * the stale-lock threshold, and an observation is not a state change.
   *
   * @param {string}  memberId    member_access.id
   * @param {boolean} disappeared true → stamp NOW() (first strike);
   *                              false → clear to NULL (recovery)
   */
  async markKisiUserObservation(memberId, disappeared) {
    if (disappeared) {
      await db.query(
        `UPDATE member_access SET kisi_user_disappeared_observed_at = NOW()
         WHERE id = $1`,
        [memberId]
      );
    } else {
      await db.query(
        `UPDATE member_access SET kisi_user_disappeared_observed_at = NULL
         WHERE id = $1`,
        [memberId]
      );
    }
  }

  /**
   * DR-023 / Phase 1 (3B strike clock): records one "not paying in Wix"
   * observation against the member's ACTIVE source row(s) for one plan.
   * Observational only — never touches status or updated_at (updated_at feeds
   * the stale-lock threshold; an observation is not a state change) and never
   * removes anything. Phase 3b reads the clock to decide; Phase 1 only records.
   *
   * Columns come from migration M3 (reconcile-not-paying-strike.sql). The code
   * must work BEFORE that migration is applied: Postgres 42703 (undefined
   * column) → one warn per process + { recorded:false, reason:'columns_missing' }.
   * Any other error → warn + { recorded:false }. NEVER throws.
   *
   * @param {string} accessId      member_access.id
   * @param {string} sourcePlanId  member_access_sources.source_plan_id
   * @returns {Promise<{recorded: true, rowCount: number} | {recorded: false, reason?: string}>}
   */
  async recordNotPayingObservation(accessId, sourcePlanId) {
    try {
      const result = await db.query(
        `UPDATE member_access_sources
         SET not_paying_since        = COALESCE(not_paying_since, NOW()),
             not_paying_last_seen_at = NOW(),
             not_paying_observations = COALESCE(not_paying_observations, 0) + 1
         WHERE access_id = $1
           AND source_plan_id = $2
           AND status = 'active'`,
        [accessId, sourcePlanId]
      );
      return { recorded: true, rowCount: (result && result.rowCount) || 0 };
    } catch (err) {
      if (err && err.code === '42703') {
        this._warnNotPayingColumnsMissing('record');
        return { recorded: false, reason: 'columns_missing' };
      }
      log.warn('adapter.not_paying.record_failed', {
        accessId, sourcePlanId, errorCode: (err && err.code) || null,
      }, err);
      return { recorded: false };
    }
  }

  /**
   * DR-023 / Phase 1 (3B strike clock): resets the not-paying clock for one
   * (access, plan) back to NULL / NULL / 0 — the member is PAYING again.
   * Only rows that actually carry a clock are written (identical end state;
   * avoids a no-op UPDATE on every paying member every sweep). Same contract
   * as recordNotPayingObservation: no status / updated_at write, 42703 →
   * columns_missing (one warn per process), other errors → warn, NEVER throws.
   *
   * @param {string} accessId      member_access.id
   * @param {string} sourcePlanId  member_access_sources.source_plan_id
   * @returns {Promise<{cleared: true, rowCount: number} | {cleared: false, reason?: string}>}
   */
  async clearNotPayingObservation(accessId, sourcePlanId) {
    try {
      const result = await db.query(
        `UPDATE member_access_sources
         SET not_paying_since        = NULL,
             not_paying_last_seen_at = NULL,
             not_paying_observations = 0
         WHERE access_id = $1
           AND source_plan_id = $2
           AND (not_paying_since IS NOT NULL
                OR not_paying_last_seen_at IS NOT NULL
                OR COALESCE(not_paying_observations, 0) <> 0)`,
        [accessId, sourcePlanId]
      );
      return { cleared: true, rowCount: (result && result.rowCount) || 0 };
    } catch (err) {
      if (err && err.code === '42703') {
        this._warnNotPayingColumnsMissing('clear');
        return { cleared: false, reason: 'columns_missing' };
      }
      log.warn('adapter.not_paying.clear_failed', {
        accessId, sourcePlanId, errorCode: (err && err.code) || null,
      }, err);
      return { cleared: false };
    }
  }

  /**
   * One warn per process for the pre-migration (M3 not yet applied) state —
   * every sweep would otherwise emit one per member. The flag lives on the
   * exported singleton, so it is per-process.
   */
  _warnNotPayingColumnsMissing(op) {
    if (this._notPayingColumnsMissingWarned) return;
    this._notPayingColumnsMissingWarned = true;
    log.warn('adapter.not_paying.columns_missing', {
      op,
      migration: 'migrations/reconcile-not-paying-strike.sql',
    });
  }

  /**
   * Parks a member whose Kisi user has been created but group assignment is deferred
   * because the plan's startDate is in the future.
   *
   * S-11/DR-046: per-plan state ('pending_start' + scheduled_start_date) lives on
   * member_access_sources. One source row written per mapping.
   *
   * The access row stays 'in_flight' temporarily and gets recomputed to 'inactive'
   * (no active sources yet — pending_start is not 'active'). When orderStarted arrives,
   * grant-revoke flips the source row to 'active' and the rollup picks up.
   *
   * @param {string} memberId   member_access.id
   * @param {string} tenantId
   * @param {string} scheduledStartDate  ISO-8601 string
   * @param {Array}  mappings  [{ mappingId, hardwareGroupId, sourcePlanId }] — required
   */
  async parkPendingStart(memberId, tenantId, scheduledStartDate, mappings) {
    if (!Array.isArray(mappings) || mappings.length === 0) {
      // No mappings means we have no source-row identity to write. Park access at
      // 'inactive' — the parking signal lives in the queue/error path, not here.
      log.warn('adapter.park_pending_start.no_mappings', {
        memberId, tenantId, scheduledStartDate,
      });
      await db.query(
        `UPDATE member_access SET status = 'inactive', updated_at = NOW() WHERE id = $1`,
        [memberId]
      ).catch(err =>
        log.error('adapter.park_pending_start.update_failed', { memberId }, err)
      );
      return;
    }

    // Write one source row per mapping in 'pending_start' status with scheduled_start_date.
    for (const { mappingId, hardwareGroupId, sourcePlanId } of mappings) {
      await db.query(
        `INSERT INTO member_access_sources
           (client_id, access_id, source_type, source_plan_id, hardware_group_id,
            mapping_id, status, scheduled_start_date)
         VALUES ($1, $2, 'plan', $3, $4, $5, 'pending_start', $6)
         ON CONFLICT (client_id, access_id, source_type, source_plan_id, hardware_group_id) DO UPDATE
           SET status = 'pending_start',
               scheduled_start_date = EXCLUDED.scheduled_start_date,
               updated_at = NOW()`,
        [tenantId, memberId, sourcePlanId || null, hardwareGroupId || null,
         mappingId || null, scheduledStartDate]
      ).catch(err =>
        log.error('adapter.park_pending_start.source_write_failed',
                  { memberId, tenantId, mappingId }, err)
      );
    }

    // Recompute access status from sources — 'pending_start' is not 'active' so this
    // resolves to 'inactive'. Reconcile / orderStarted will flip when ready.
    await this.rollupAccessStatus(memberId).catch(err =>
      log.error('adapter.park_pending_start.access_rollup_failed', { memberId }, err)
    );

    this._incrementActivity(tenantId, 'events_received').catch(err =>
      log.warn('adapter.activity_update_failed', { field: 'events_received' }, err)
    );
  }

  /**
   * Parks a member whose grant cannot complete because hardware isn't configured yet.
   *
   * Two sub-cases:
   *   (a) mappings provided    → write source rows in 'pending_hardware' status. Reconcile
   *                              picks them up when API key / groups become available.
   *   (b) mappings empty/null  → no source-row identity to write. Access stays 'inactive'.
   *                              The parking signal lives in config_alert_log (queue-worker
   *                              already writes it via retryEngine.handleFailure / direct
   *                              alert insert when mappings are empty).
   *
   * S-11/DR-046: per-plan parking state lives on member_access_sources, never on access row.
   *
   * @param {string} memberId   member_access.id
   * @param {string} tenantId
   * @param {Array}  [mappings]  optional [{ mappingId, hardwareGroupId, sourcePlanId }]
   */
  async parkPendingHardware(memberId, tenantId, mappings) {
    if (!Array.isArray(mappings) || mappings.length === 0) {
      // Sub-case (b): no mappings — access row goes to 'inactive', signal lives elsewhere.
      log.info('adapter.park_pending_hardware.no_mappings', { memberId, tenantId });
      await db.query(
        `UPDATE member_access SET status = 'inactive', updated_at = NOW() WHERE id = $1`,
        [memberId]
      ).catch(err =>
        log.error('adapter.park_pending_hardware.update_failed', { memberId }, err)
      );
      return;
    }

    // Sub-case (a): write source rows in 'pending_hardware' status. role_assignment_id NULL —
    // no Kisi call has fired. Reconcile populates role_assignment_id when the actual grant lands.
    for (const { mappingId, hardwareGroupId, sourcePlanId } of mappings) {
      await db.query(
        `INSERT INTO member_access_sources
           (client_id, access_id, source_type, source_plan_id, hardware_group_id,
            mapping_id, status)
         VALUES ($1, $2, 'plan', $3, $4, $5, 'pending_hardware')
         ON CONFLICT (client_id, access_id, source_type, source_plan_id, hardware_group_id) DO UPDATE
           SET status = 'pending_hardware', updated_at = NOW()`,
        [tenantId, memberId, sourcePlanId || null, hardwareGroupId || null, mappingId || null]
      ).catch(err =>
        log.error('adapter.park_pending_hardware.source_write_failed',
                  { memberId, tenantId, mappingId }, err)
      );
    }

    // Recompute access status from sources — 'pending_hardware' is not 'active' so this
    // resolves to 'inactive'. Operator UI surfaces the per-plan pending state from sources.
    await this.rollupAccessStatus(memberId).catch(err =>
      log.error('adapter.park_pending_hardware.access_rollup_failed', { memberId }, err)
    );
  }

  /**
   * Daily UPSERT for client_activity_summary (DR-024).
   * Fault-tolerant — all callers .catch() this. Never awaited in critical paths.
   * UNCHANGED from prior schema.
   *
   * @param {string} tenantId
   * @param {string} field  one of: events_received, grants_completed, revokes_completed, errors_count
   */
  async _incrementActivity(tenantId, field) {
    const allowed = ['events_received', 'grants_completed', 'revokes_completed', 'errors_count'];
    if (!allowed.includes(field)) throw new Error(`Unknown activity field: ${field}`);

    await db.query(
      `INSERT INTO client_activity_summary (client_id, summary_date, ${field})
       VALUES ($1, CURRENT_DATE, 1)
       ON CONFLICT (client_id, summary_date)
       DO UPDATE SET ${field} = client_activity_summary.${field} + 1, updated_at = NOW()`,
      [tenantId]
    );
  }

  // ── OB-89 Gate 2 helpers ────────────────────────────────────────────

  /**
   * Wrapper around hardware findUserByEmail + createUser. Isolated so Gate 2
   * can call it twice — first with original inputs, again with recovered inputs.
   */
  async _callHardwareToResolveIdentity(hardwarePlatform, apiKey, email, name, options = {}) {
    let hardwareUserId = await hardwareAdapter.findUserByEmail(hardwarePlatform, apiKey, email);
    if (hardwareUserId) {
      log.info('adapter.identity_found', { hardwarePlatform, hardwareUserId });
      return hardwareUserId;
    }
    log.info('adapter.identity_creating', { hardwarePlatform, email, userPattern: options.userPattern || 'invited' });
    try {
      return await hardwareAdapter.createUser(hardwarePlatform, apiKey, email, name, options);
    } catch (err) {
      // Kisi 409 'The record already exists' — user was created between findUserByEmail and createUser.
      // Causes: concurrent grants for same member, search index lag, prior partial run.
      // Recovery: re-query by email; if found, reuse that ID.
      const isAlreadyExists =
        (err.statusCode === 409 || err.status === 409) &&
        /already exists/i.test(err.message || '');
      if (!isAlreadyExists) throw err;

      // INFO, not WARN (2026-10-15): this is the duplicate-webhook race resolving itself —
      // the sibling job created the user a moment ago and we reuse it on the next line.
      log.info('adapter.identity.create_409_recovering', {
        hardwarePlatform, email,
        message: 'Kisi returned 409 on createUser — re-querying by email to reuse existing ID',
      });
      hardwareUserId = await hardwareAdapter.findUserByEmail(hardwarePlatform, apiKey, email);
      if (hardwareUserId) {
        log.info('adapter.identity.create_409_recovered', { hardwarePlatform, hardwareUserId, email });
        return hardwareUserId;
      }
      // Re-query failed too — surface the original 409.
      throw err;
    }
  }

  /**
   * OB-89 Gate 2 — recovery ladder for missing identity inputs.
   * Returns { email, name, source } on success, or null when exhausted.
   *
   * Tier 1: Wix Members API — authoritative, fetches current loginEmail + name.
   * Tier 2: DB cache — member_master.email from a prior event.
   * Tier 3: None — return null, caller parks as pending_identity.
   */
  async _recoverMissingEmail(memberId, tenantId, platformMemberId) {
    if (!tenantId || !platformMemberId) {
      log.warn('adapter.identity.gate2_skipped', {
        memberId, reason: 'missing_tenantId_or_platformMemberId',
      });
      return null;
    }

    // Tier 1: Wix Members API
    try {
      const clientRow = (await db.query(
        `SELECT source_api_key, source_site_id FROM clients WHERE id = $1`,
        [tenantId]
      )).rows[0];
      if (clientRow?.source_api_key && clientRow?.source_site_id) {
        const { decryptApiKey } = require('../core/crypto-utils');
        const wixMembersApi    = require('./wix/wix-members-api');
        const wixApiKey = decryptApiKey(clientRow.source_api_key);
        const member = await wixMembersApi.getMemberById(
          wixApiKey, clientRow.source_site_id, platformMemberId
        );
        if (member && member.email) {
          // DR-001-A narrow Gate 2 write path — cache to member_master
          // Resolve member_master_id from member_access
          const masterIdRow = (await db.query(
            `SELECT member_master_id FROM member_access WHERE id = $1`, [memberId]
          )).rows[0];
          if (masterIdRow) {
            await db.query(
              `UPDATE member_master
               SET email        = COALESCE($2, email),
                   first_name   = COALESCE($3, first_name),
                   last_name    = COALESCE($4, last_name),
                   display_name = COALESCE($5, display_name),
                   phone        = COALESCE($6, phone),
                   updated_at   = NOW()
               WHERE id = $1`,
              [
                masterIdRow.member_master_id,
                member.email, member.firstName, member.lastName,
                member.name, member.phone,
              ]
            ).catch(err => {
              log.warn('adapter.identity.gate2_cache_write_failed', { memberId, code: err.code }, err);
            });
          }

          return {
            email: member.email,
            name:  member.name || null,
            firstName: member.firstName || null,
            lastName:  member.lastName  || null,
            phone:     member.phone     || null,
            source: 'wix_members_api',
          };
        }
        log.warn('adapter.identity.gate2_tier1_no_email', {
          memberId, platformMemberId, memberFound: !!member,
        });
      } else {
        log.warn('adapter.identity.gate2_tier1_skipped', {
          memberId, reason: 'client_missing_source_api_key_or_site_id',
        });
      }
    } catch (err) {
      log.error('adapter.identity.gate2_tier1_failed', {
        memberId, platformMemberId, httpStatus: err.statusCode, code: err.code,
      }, err);
    }

    // Tier 2: DB cache — member_master.email
    try {
      const masterIdRow = (await db.query(
        `SELECT member_master_id FROM member_access WHERE id = $1`, [memberId]
      )).rows[0];
      if (masterIdRow) {
        const cached = (await db.query(
          `SELECT email, display_name, first_name, last_name
           FROM member_master WHERE id = $1`,
          [masterIdRow.member_master_id]
        )).rows[0];
        if (cached?.email) {
          const composed = [cached.first_name, cached.last_name].filter(Boolean).join(' ').trim();
          return {
            email: cached.email,
            name: cached.display_name || composed || cached.email,
            source: 'db_cache',
          };
        }
      }
    } catch (err) {
      log.error('adapter.identity.gate2_tier2_failed', { memberId }, err);
    }

    return null;
  }

  /**
   * OB-89 Gate 2 — park a member whose grant cannot proceed.
   * Transitions member_access.status from 'in_flight' to 'pending_identity'.
   *
   * @param {string} memberId   member_access.id
   */
  async _parkPendingIdentity(memberId, tenantId, missingFields) {
    try {
      await db.query(
        `UPDATE member_access
         SET status = 'pending_identity', updated_at = NOW()
         WHERE id = $1`,
        [memberId]
      );
      log.info('adapter.identity.parked', { memberId, tenantId, missingFields });
    } catch (err) {
      log.error('adapter.identity.park_failed', { memberId, tenantId, missingFields }, err);
      throw err;
    }
  }
}

module.exports = new StandardAdapter();
module.exports.LOCATION_LAPSE_REASON = LOCATION_LAPSE_REASON;
module.exports.PLAN_PAUSE_REASON = PLAN_PAUSE_REASON;
