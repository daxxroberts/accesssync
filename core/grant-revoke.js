/**
 * @file grant-revoke.js
 * @layer core/layer4
 * @role provisioning
 * @reads plan_mappings, member_identity, member_access_log, member_role_assignments
 * @writes member_access_log, config_alert_log, plan_mapping_groups (health_status), diagnostic_log (via logger)
 * @calls hardware-adapter
 * @exports processGrant, processRevoke
 * @dr DR-022, DR-026
 *
 * grant-revoke.js
 * Core Engine (Layer 4)
 *
 * Responsibilities:
 * - Pure grant and revoke logic
 * - Hardware calls via hardwareAdapter (Layer 5) — never calls Kisi/Seam directly
 * - Audit trail writes to member_access_log and config_alert_log
 * - Returns targetStatus to queue-worker so Standard Adapter (Layer 3) can write state
 *
 * Does NOT write to member_identity or member_access_state (DR-023 — Standard Adapter owns these).
 * Identity is resolved before this module is called. Lock is acquired before. State is written after.
 */

const db = require('../db');
const hardwareAdapter = require('../adapters/hardware-adapter');
const planMappingResolver = require('./plan-mapping-resolver');
const { decryptApiKey } = require('./crypto-utils');
const { log } = require('./logger');
const { getTraceId, getActor } = require('./trace-context');
const { logMemberAccessEvent } = require('./member-access-log');

// DR-050 — which synthetic revoke sources represent the Wix plan itself ending, vs a
// seat/hardware-assignment change with the plan still active on Wix. Allow-list (not
// exclude-list) matches the defensive pattern already used by member-mailer.js's
// GRANT/REVOKE_ALLOWED_SYNTHETIC: an unrecognized future synthetic source defaults to
// NOT genuine, so member_billing.status is never wrongly flipped to 'cancelled' by a
// source nobody has reviewed yet. A real (non-synthetic) Wix webhook is always genuine.
//
// 'reconciliation.reconcile_member' is included because reconcileMember() only queues
// this synthetic revoke after confirming zero active Wix subscriptions for the member
// (see core/reconciliation.js case 7b) — it is a verified cancellation the webhook
// missed, not a self-heal. 'multi-member.holder_release' / '.remove_sub' are excluded —
// those are seat changes; the plan holder's Wix subscription is still active.
// 'day-pass-sweep.expired' (OB-98 / OB-251): the pass's valid_until has passed —
// the single-payment order is genuinely over, so its billing row flips 'cancelled'.
// 'reconciliation.wix_not_paying' (Phase 3c, 2026-11-05): the sweep finishing a removal for a
// plan both Wix reads show ENDED, seen on 3 sweeps over 48 h — the cancellation the webhook
// failed to finish. 'reconciliation.finish_removal' is not here: it removes nothing and names
// no plan (only the Kisi account delete is re-run).
const BILLING_CANCEL_ALLOWED_SYNTHETIC = new Set([
  'reconciliation.reconcile_member', 'day-pass-sweep.expired', 'reconciliation.wix_not_paying',
]);

/**
 * Does this day-pass source row belong to the pass a revoke event names? Rows are
 * stored under a claim key — product#order#unit (unit is always 1 since quantity became
 * consecutive days; older rows may carry 2..N) — so each paid order expires alone:
 *   - the expiry sweep names the exact key            → that one row
 *   - a real Wix cancellation names the PRODUCT (and usually the order) → every row
 *     of that order; with no order on the event, every pass of that product
 * A legacy row stored under the bare product id matches the product as before.
 */
function _dayPassRowMatches(rowKey, planId, wixOrderId) {
  if (!planId || !rowKey) return true;          // unscoped event / legacy row: unchanged
  if (rowKey === planId) return true;
  if (!rowKey.startsWith(planId + '#')) return false;
  return wixOrderId ? rowKey.startsWith(`${planId}#${wixOrderId}#`) : true;
}

function _isGenuineBillingCancellation(wixEvent) {
  if (!wixEvent || !wixEvent.synthetic) return true;
  return BILLING_CANCEL_ALLOWED_SYNTHETIC.has(wixEvent.syntheticSource);
}

/**
 * Is this assignRole failure Kisi's "the assignee does not exist" answer? Kisi answers
 * 422 assignee must exist for a deleted user, not 404 (trace 8c92ad90, 2026-10-15) —
 * kisi-connector maps it to HARDWARE_VALIDATION_ERROR with the body attached. Matched
 * narrowly (422 + errors.assignee + "must exist") so every other 422 still rethrows.
 */
function _isAssigneeMissing(err) {
  if (!err || err.statusCode !== 422) return false;
  const assignee = err.body && err.body.errors && err.body.errors.assignee;
  return Array.isArray(assignee) && assignee.some(m => typeof m === 'string' && /must exist/i.test(m));
}

class GrantRevokeLogic {

  /**
   * Executes the hardware grant for a member across all active plan mappings.
   * Called by queue-worker after Standard Adapter resolves identity and acquires lock.
   *
   * @param {string} tenantId
   * @param {string} memberId         member_identity.id
   * @param {string} hardwareUserId   resolved hardware platform user ID
   * @param {Array}  mappings         from planMappingResolver.resolve() — array of active mappings
   * @param {Object} wixEvent         standard event object
   * @returns {Array} assignments     [{ mappingId, roleAssignmentId }] — passed to completeGrant()
   */
  async processGrant(tenantId, memberId, hardwareUserId, mappings, wixEvent) {
    const assignments = [];
    const failedGroups = []; // [{ mapping, err, reason }] — reason is for logs only
    let newHardwareCallMade = false; // only true when assignRole() was actually called
    // Phase 1 fix round (F3): door-system accounts (platform + key) on which
    // getUserById has confirmed this member's hardware user is GONE → the
    // HARDWARE_USER_GONE error. Any further assignRole on the same account would
    // 404 the same way, so it is skipped — but the loop itself keeps going so a
    // later mapping satisfied by the OB-47 reuse path (no hardware call) is still
    // collected, exactly as HEAD collected it. See the end-of-loop decision.
    const userGoneByAccount = new Map();
    const accountKey = (m) => `${m.hardwarePlatform}|${m.apiKey}`;

    for (const mapping of mappings) {
      const apiKey = mapping.apiKey;

      // Idempotency guard: if any prior grant already created a hardware
      // role_assignment for this member on this group, reuse it.
      // Two separate checks:
      //   1. Exact match (member, mapping, group) — retry of the same job
      //   2. Group-only match (member, group, any mapping) — second plan that
      //      shares the same Kisi group as a previously-granted plan. Kisi
      //      returns 409 in both cases; the member already has the door open.
      // We intentionally still INSERT a new member_role_assignments row in
      // completeGrant with this mapping_id so the source is correctly tracked.
      // OB-47: Pre-grant source check (DR-034).
      // Check member_access_sources for an existing permanent row on this group.
      // A permanent row means the member already has hardware access from another
      // active source — making a second hardware assignRole call would be redundant
      // (Kisi returns 409) and could corrupt valid_until on a permanent assignment.
      // We still record the new source row so revoke tracking stays accurate.
      if (mapping.hardwareGroupId) {
        // Day-pass rows (source_type='day_pass') hold a group-link id, not a role
        // assignment — a permanent grant must never adopt one as "existing access".
        const sourceCheck = await db.query(
          `SELECT source_plan_id, source_type, role_assignment_id
           FROM member_access_sources
           WHERE access_id = $1
             AND hardware_group_id = $2
             AND source_type <> 'day_pass'
           ORDER BY created_at ASC
           LIMIT 1`,
          [memberId, mapping.hardwareGroupId]
        );
        if (sourceCheck.rows.length > 0 && sourceCheck.rows[0].role_assignment_id) {
          const priorRaId = sourceCheck.rows[0].role_assignment_id;
          log.info('grant.role.source_exists', {
            clientId: tenantId, memberId,
            platformMemberId: wixEvent.platformMemberId,
            hardwareGroupId: mapping.hardwareGroupId,
            mappingId: mapping.mappingId,
            priorSourcePlanId: sourceCheck.rows[0].source_plan_id,
            priorSourceType:   sourceCheck.rows[0].source_type,
            roleAssignmentId:  priorRaId,
            reason: 'permanent_access_exists',
            stage: 'grant', result: 'skipped',
          });
          assignments.push({
            accessId:           memberId,
            mappingId:          mapping.mappingId,
            roleAssignmentId:   String(priorRaId),
            hardwareCallMade:   false,   // reused — completeGrant must not count it as a grant
            hardwareGroupId:    mapping.hardwareGroupId,
            hardwarePlatform:   mapping.hardwarePlatform,
            sourcePlanId:       wixEvent.planId || null,
            sourceType:         wixEvent.eventType === 'booking.confirmed' ? 'booking' : 'plan',
            wixOrderId:         wixEvent.wixOrderId || null,
            seatOrderIds:       wixEvent.seatOrderIds || null,   // reconcile's paying order ids (DR-051 seat read per order)
            wixSubscriptionId:  wixEvent.wixSubscriptionId || null,
            planName:           wixEvent.planName || null,
            cycleIndex:         wixEvent.cycleIndex || null,
            effectiveStart:     wixEvent.startDate || null,
            planEndDate:        wixEvent.endDate || null,
          });
          continue; // Hardware call skipped — source row recorded via completeGrant
        }
      }

      const existing = await db.query(
        `SELECT role_assignment_id, mapping_id FROM member_access_sources
         WHERE access_id = $1
           AND hardware_group_id = $2
           AND role_assignment_id IS NOT NULL
           AND source_type <> 'day_pass'
         ORDER BY created_at ASC
         LIMIT 1`,
        [memberId, mapping.hardwareGroupId || null]
      );
      if (existing.rows.length > 0 && existing.rows[0].role_assignment_id) {
        const priorId = existing.rows[0].role_assignment_id;
        const samePlan = existing.rows[0].mapping_id === mapping.mappingId;
        const newIsTimeLimited = mapping.accessType === 'time_limited';

        log.info('grant.role.reused', {
          clientId: tenantId, memberId,
          platformMemberId: wixEvent.platformMemberId,
          hardwareGroupId: mapping.hardwareGroupId,
          mappingId: mapping.mappingId,
          priorMappingId: existing.rows[0].mapping_id,
          roleAssignmentId: priorId,
          reason: samePlan ? 'retry' : 'shared_group',
          newAccessType: mapping.accessType || 'permanent',
          stage: 'grant', result: 'skipped',
        });

        // Kisi enforces one role per group — can't create a second assignment with a
        // different valid_until. Source tracking in member_access_sources handles revoke
        // safety: this plan's source row is still recorded via completeGrant, so
        // cancelling the other plan won't revoke hardware access until all sources gone.
        if (!samePlan && newIsTimeLimited) {
          log.warn('grant.role.time_limit_not_applied', {
            clientId: tenantId, memberId,
            platformMemberId: wixEvent.platformMemberId,
            hardwareGroupId: mapping.hardwareGroupId,
            mappingId: mapping.mappingId,
            note: 'New plan is time-limited but group already has a role assignment. Member retains existing access; source row still recorded for revoke tracking.',
            stage: 'grant', result: 'skipped',
          });
        }

        assignments.push({
          accessId:           memberId,
          mappingId:          mapping.mappingId,
          roleAssignmentId:   String(priorId),
          hardwareCallMade:   false,   // reused — completeGrant must not count it as a grant
          hardwareGroupId:    mapping.hardwareGroupId,
          hardwarePlatform:   mapping.hardwarePlatform,
          sourcePlanId:       wixEvent.planId || null,
          sourceType:         wixEvent.eventType === 'booking.confirmed' ? 'booking' : 'plan',
          wixOrderId:         wixEvent.wixOrderId || null,
          seatOrderIds:       wixEvent.seatOrderIds || null,   // reconcile's paying order ids (DR-051 seat read per order)
          wixSubscriptionId:  wixEvent.wixSubscriptionId || null,
          planName:           wixEvent.planName || null,
          cycleIndex:         wixEvent.cycleIndex || null,
          effectiveStart:     wixEvent.startDate || null,
          planEndDate:        wixEvent.endDate || null,
        });
        continue; // Skip hardware call for this mapping
      }

      // F3: the user is already confirmed gone on this door-system account — this
      // mapping needs a real assignRole, which would 404 the same way. Record it as
      // failed (group health untouched) without calling the door system again.
      if (userGoneByAccount.has(accountKey(mapping))) {
        failedGroups.push({ mapping, err: userGoneByAccount.get(accountKey(mapping)), reason: 'user_gone' });
        continue;
      }

      log.info('grant.role.assigning', {
        clientId: tenantId, memberId, hardwareUserId,
        platformMemberId: wixEvent.platformMemberId,
        hardwareGroupId: mapping.hardwareGroupId,
        mappingId: mapping.mappingId,
        stage: 'grant', result: 'start',
      });
      // K-2: On 404 (group deleted), flag the specific group row and continue the loop.
      // Other groups on the same mapping still get attempted — member gets partial access.
      // Phase 1 (I-6): the group is only flagged after getUserById confirms the USER
      // still exists — see the catch below.
      // Phase 1 fix round (F3/F4): every per-mapping failure recorded below — group
      // gone, user gone, ambiguous 404, unresolved 409 — is a PARTIAL failure. The
      // loop continues and the whole-job outcome is decided once, after the loop,
      // with HEAD's rule: return whatever was collected; throw only if nothing was.
      // A thrown grant makes queue-worker release the lock as 'failed' (the member's
      // access row goes inactive), so throwing while assignments were collected
      // would downgrade a member HEAD kept active.
      try {
        const roleId = await hardwareAdapter.assignRole(
          mapping.hardwarePlatform, apiKey, hardwareUserId, mapping.hardwareGroupId
        );
        newHardwareCallMade = true;
        assignments.push({
          accessId:           memberId,
          mappingId:          mapping.mappingId,
          roleAssignmentId:   String(roleId),
          hardwareCallMade:   true,
          hardwareGroupId:    mapping.hardwareGroupId,
          hardwarePlatform:   mapping.hardwarePlatform,
          sourcePlanId:       wixEvent.planId || null,
          sourceType:         wixEvent.eventType === 'booking.confirmed' ? 'booking' : 'plan',
          wixOrderId:         wixEvent.wixOrderId || null,
          seatOrderIds:       wixEvent.seatOrderIds || null,   // reconcile's paying order ids (DR-051 seat read per order)
          wixSubscriptionId:  wixEvent.wixSubscriptionId || null,
          planName:           wixEvent.planName || null,
          cycleIndex:         wixEvent.cycleIndex || null,
          effectiveStart:     wixEvent.startDate || null,
          planEndDate:        wixEvent.endDate || null,
        });
      } catch (err) {
        // Kisi answers 422 assignee must exist for a deleted user, not 404 (trace
        // 8c92ad90, 2026-10-15). It goes through the same user lookup as a 404, but a
        // 422 names the ASSIGNEE — it is never evidence the group is gone, so it can
        // never reach the group-flagging branch below.
        const assigneeMissing = _isAssigneeMissing(err);
        if (err.code === 'HARDWARE_RESOURCE_NOT_FOUND' || assigneeMissing) {
          // Phase 1 (I-6): a 404 on assignRole is ambiguous — Kisi returns it when the
          // GROUP is gone AND when the USER is gone. Flagging the group on a user-gone
          // 404 marks a working door 'not_found' and hides it from every member. So
          // before touching plan_mapping_groups, ask the door system whether the user
          // still exists:
          //   null            → the user is gone. Group untouched, no group_not_found
          //                     alert. Record HARDWARE_USER_GONE for this mapping and
          //                     make no further assignRole call on this door-system
          //                     account (every one would 404 the same way).
          //   a user object   → the user exists, so the group really is gone →
          //                     existing group-not-found handling below, unchanged.
          //   lookup throws, or returns anything else → we can't tell which resource
          //                     is gone. Fail safe: record the ORIGINAL 404 without
          //                     flagging the group (a door must never be hidden from
          //                     every member on an ambiguous 404), and keep going —
          //                     HEAD attempted the remaining groups here too.
          // Group health is never touched on the user-gone or ambiguous paths.
          // If nothing at all is collected, the end-of-loop rule throws
          // failedGroups[0].err — HARDWARE_USER_GONE or the original 404.
          let hardwareUser;
          try {
            hardwareUser = await hardwareAdapter.getUserById(
              mapping.hardwarePlatform, apiKey, hardwareUserId
            );
          } catch (lookupErr) {
            log.warn('grant.not_found_ambiguous', {
              clientId: tenantId, memberId, hardwareUserId,
              platformMemberId: wixEvent.platformMemberId,
              mappingId: mapping.mappingId,
              hardwareGroupId: mapping.hardwareGroupId,
              reason: 'user_lookup_failed',
              lookupErrorCode: (lookupErr && lookupErr.code) || null,
              collectedSoFar: assignments.length,
              stage: 'grant', result: 'failed',
            }, err);
            failedGroups.push({ mapping, err, reason: 'not_found_ambiguous' });
            continue;
          }

          if (hardwareUser === null) {
            const goneErr = new Error(
              `Hardware user ${hardwareUserId} no longer exists on ${mapping.hardwarePlatform} ` +
              `(assignRole ${err.statusCode || 404} on group ${mapping.hardwareGroupId}); group not flagged`
            );
            goneErr.code = 'HARDWARE_USER_GONE';
            // Carry the 404/422 status so queue-worker's 4xx classification dead-letters
            // this immediately (UnrecoverableError) — a retry would fail the same way.
            // queue-worker first recreates the user once (_processGrantRecoveringUser).
            goneErr.statusCode = err.statusCode || 404;
            goneErr.hardwareUserId = hardwareUserId;
            goneErr.hardwarePlatform = mapping.hardwarePlatform;
            goneErr.cause = err;
            log.warn('grant.user_gone', {
              clientId: tenantId, memberId, hardwareUserId,
              platformMemberId: wixEvent.platformMemberId,
              mappingId: mapping.mappingId,
              hardwareGroupId: mapping.hardwareGroupId,
              collectedSoFar: assignments.length,
              stage: 'grant', result: 'failed',
            }, goneErr);
            userGoneByAccount.set(accountKey(mapping), goneErr);
            failedGroups.push({ mapping, err: goneErr, reason: 'user_gone' });
            continue;
          }

          if (!hardwareUser || typeof hardwareUser !== 'object') {
            log.warn('grant.not_found_ambiguous', {
              clientId: tenantId, memberId, hardwareUserId,
              platformMemberId: wixEvent.platformMemberId,
              mappingId: mapping.mappingId,
              hardwareGroupId: mapping.hardwareGroupId,
              reason: 'user_lookup_unexpected_result',
              collectedSoFar: assignments.length,
              stage: 'grant', result: 'failed',
            }, err);
            failedGroups.push({ mapping, err, reason: 'not_found_ambiguous' });
            continue;
          }

          // The user exists but Kisi still said the assignee must exist. We can't say
          // why — but it is not the group, so record the 422 and leave group health alone.
          if (assigneeMissing) {
            log.warn('grant.assignee_missing_user_present', {
              clientId: tenantId, memberId, hardwareUserId,
              platformMemberId: wixEvent.platformMemberId,
              mappingId: mapping.mappingId,
              hardwareGroupId: mapping.hardwareGroupId,
              collectedSoFar: assignments.length,
              stage: 'grant', result: 'failed',
            }, err);
            failedGroups.push({ mapping, err, reason: 'assignee_missing_user_present' });
            continue;
          }

          log.warn('grant.group_not_found', {
            clientId: tenantId, memberId,
            platformMemberId: wixEvent.platformMemberId,
            mappingId: mapping.mappingId,
            hardwareGroupId: mapping.hardwareGroupId,
            stage: 'grant', result: 'failed',
          }, err);
          // Flag the specific dead group — mapping stays active, other groups keep working
          const _tid = getTraceId() || null;
          const _actor = getActor() || {};
          setImmediate(() => {
            db.query(
              `UPDATE plan_mapping_groups SET health_status = 'not_found'
               WHERE mapping_id = $1 AND hardware_group_id = $2`,
              [mapping.mappingId, mapping.hardwareGroupId]
            ).catch(() => {});
            db.query(
              `INSERT INTO config_alert_log (client_id, alert_type, hardware_ref, trace_id, actor_type, actor_id)
               VALUES ($1, 'group_not_found', $2, $3, $4, $5)`,
              [tenantId, mapping.hardwareGroupId, _tid, _actor.type || null, _actor.id || null]
            ).catch(() => {});
          });
          failedGroups.push({ mapping, err, reason: 'group_not_found' });
          continue; // Try remaining groups
        }
        if (err && err.code === 'KISI_ROLE_CONFLICT_UNRESOLVED') {
          // Phase 1 fix round (F4 / P-4): Kisi answered 409 ("already assigned") but
          // the adapter's recovery read found no matching (user, group, group_basic)
          // assignment. This one mapping can't be recorded — treat it as a partial
          // failure and keep going. The group's health is NOT touched (the door
          // itself is fine). If every mapping fails, the end-of-loop rule throws, as
          // HEAD's all-failed path did — no new status transition.
          log.warn('grant.role.conflict_unresolved', {
            clientId: tenantId, memberId, hardwareUserId,
            platformMemberId: wixEvent.platformMemberId,
            mappingId: mapping.mappingId,
            hardwareGroupId: mapping.hardwareGroupId,
            collectedSoFar: assignments.length,
            stage: 'grant', result: 'failed',
          }, err);
          failedGroups.push({ mapping, err, reason: 'role_conflict_unresolved' });
          continue;
        }
        throw err; // Any other error still throws immediately
      }
    }

    // If ALL groups failed, dead-letter the job (HEAD's all-failed outcome). The
    // first recorded failure is thrown: HARDWARE_USER_GONE, the original 404, or
    // KISI_ROLE_CONFLICT_UNRESOLVED — whichever mapping failed first.
    if (failedGroups.length > 0 && assignments.length === 0) {
      throw failedGroups[0].err;
    }
    // If some succeeded and some failed, log warning but return successful assignments
    if (failedGroups.length > 0) {
      log.warn('grant.partial_failure', {
        clientId: tenantId, memberId,
        platformMemberId: wixEvent.platformMemberId,
        succeeded: assignments.length,
        failed: failedGroups.length,
        failedGroups: failedGroups.map(f => f.mapping.hardwareGroupId),
        failureReasons: failedGroups.map(f => f.reason),
        stage: 'grant', result: 'failed',
      });
    }

    // Only write the provisioned log entry when a real hardware call was made.
    // Idempotency-reuse jobs (all mappings skipped via the existing-role guard) do
    // not produce a new provisioned entry — they are duplicates from Wix multi-firing
    // the same purchase event (orderCreated / orderPurchased / orderStarted).
    if (newHardwareCallMade) {
      const _first = assignments[0] || {};
      await logMemberAccessEvent({
        memberId,
        clientId: tenantId,
        eventType: 'provisioned',
        mappingId: _first.mappingId || null,
        hardwareGroupId: _first.hardwareGroupId || null,
      });
    } else {
      log.info('grant.log.skipped_duplicate', {
        clientId: tenantId, memberId,
        platformMemberId: wixEvent.platformMemberId,
        reason: 'all_assignments_reused',
        stage: 'grant', result: 'skipped',
      });
    }

    return assignments;
  }

  /**
   * Day pass (OB-98 / OB-251) — when does this credential expire?
   *
   * Precedence, and why:
   *   1. The mapping's day_pass_hours → purchase time + hours x units. Wix cannot
   *      sell a one-day plan (Pricing Plans floors length at 7 days; a Stores order
   *      has no end date at all), so for a day pass the window is AccessSync's to set.
   *      A 7-day Wix plan sold as a 24-hour pass expires here, not a week later.
   *      Quantity is consecutive days (Builder rule, 2026-09-23): a 1-Day Pass x5 is
   *      one code good for 5 x 24 h from purchase.
   *   2. Otherwise the order's own end date — the original Pricing-Plans behaviour.
   *   3. Otherwise null for a SYNTHETIC event (reconcile re-grants carry no dates and
   *      must be a no-op — throwing would flip the member inactive while the link is
   *      live, and the sweep could then never find the row).
   *   4. Otherwise throw: a real purchase with neither a configured window nor an end
   *      date would mint a credential with no expiry. Dead-letter it visibly instead.
   */
  dayPassEndDate(wixEvent, mappings = [], units = 1) {
    const hours = (mappings || [])
      .map(m => Number(m && m.dayPassHours))
      .find(h => Number.isFinite(h) && h > 0);
    const n = Number.isInteger(units) && units > 1 ? units : 1;
    if (hours) return new Date(Date.now() + hours * n * 3600_000).toISOString();

    const endDate = (wixEvent && wixEvent.endDate) || null;
    if (endDate) return endDate;
    if (wixEvent && wixEvent.synthetic) return null;

    const err = new Error(
      'Day pass grant needs an expiry: set a pass length on the plan mapping, or the order must carry an end date'
    );
    err.code = 'DAY_PASS_NO_END_DATE';
    throw err;
  }

  /**
   * Day pass grant: one Kisi group link (QR + access link) per claimed mapping.
   * No hardware user is involved. queue-worker has already resolved an email and
   * claimed the source rows through L3 (the cross-job mutex), so `mappings` here is
   * exactly the set this job owns. Same partial-failure rule as processGrant: return
   * what was created; throw only if nothing was (the caller releases failed claims).
   *
   * @param {Object} opts  { email, sourceKey, units, holderName }
   *   sourceKey — the claim key this pass was claimed under (product#order#1). It is
   *               what the source row is stored under, so each paid order is its own
   *               row with its own expiry; sourcePlanId stays the real product id for
   *               billing. Absent → the product id (one pass per product, legacy).
   *   units     — quantity bought; stretches the window (hours x units), one code.
   *   holderName — fallback buyer name (identity lookup) when the event carries none.
   * @returns {{ assignments: Array, links: Array }}
   *   assignments → standardAdapter.completeGrant (roleAssignmentId = group link id,
   *                 sourceType 'day_pass', planEndDate = valid_until via RI-03)
   *   links       → member-mailer (linkUrl / qrImage* — bearer credentials, never logged)
   */
  async processDayPassGrant(tenantId, memberId, mappings, wixEvent, opts = {}) {
    const units = opts.units || 1;
    const endDate = this.dayPassEndDate(wixEvent, mappings, units);
    const assignments = [];
    const links = [];
    if (!endDate) return { assignments, links };

    const failed = [];
    const sourceKey = opts.sourceKey || wixEvent.planId || null;
    const label = `Day pass · ${wixEvent.planName || opts.planName || wixEvent.planId || 'plan'}` +
      (units > 1 ? ` x${units}` : '');
    // Whose pass it is, shown first in the link's Kisi name: the name typed at Wix
    // checkout (store orders always carry it), else the name the identity lookup found.
    // An email is never used as a name.
    const emailNorm = String(opts.email || '').trim().toLowerCase();
    const holderName = [wixEvent.name, opts.holderName]
      .map(n => (typeof n === 'string' ? n.trim() : ''))
      .find(n => n && n.toLowerCase() !== emailNorm && !n.includes('@')) || null;

    for (const mapping of mappings) {
      if (!mapping.hardwareGroupId) continue;
      log.info('grant.day_pass.link_creating', {
        clientId: tenantId, memberId,
        platformMemberId: wixEvent.platformMemberId,
        mappingId: mapping.mappingId, hardwareGroupId: mapping.hardwareGroupId,
        validUntil: endDate,
        stage: 'grant', result: 'start',
      });
      try {
        const link = await hardwareAdapter.createGroupLink(mapping.hardwarePlatform, mapping.apiKey, {
          groupId:    mapping.hardwareGroupId,
          clientId:   tenantId,
          // No email to Kisi: it would send its own visitor email alongside ours, and
          // Kisi meters visitor links "sent via email". AccessSync's email is the only one.
          email:      null,
          validFrom:  wixEvent.startDate || null,
          validUntil: endDate,
          label,
          holderName,
        });
        assignments.push({
          accessId:           memberId,
          mappingId:          mapping.mappingId,
          roleAssignmentId:   String(link.id),
          hardwareGroupId:    mapping.hardwareGroupId,
          hardwarePlatform:   mapping.hardwarePlatform,
          sourcePlanId:       wixEvent.planId || null,
          sourceKey,
          sourceType:         'day_pass',
          wixOrderId:         wixEvent.wixOrderId || null,
          seatOrderIds:       wixEvent.seatOrderIds || null,   // reconcile's paying order ids (DR-051 seat read per order)
          wixSubscriptionId:  wixEvent.wixSubscriptionId || null,
          planName:           wixEvent.planName || null,
          cycleIndex:         wixEvent.cycleIndex || null,
          effectiveStart:     wixEvent.startDate || null,
          planEndDate:        endDate,
        });
        links.push({
          mappingId:       mapping.mappingId,
          hardwareGroupId: mapping.hardwareGroupId,
          hardwarePlatform: mapping.hardwarePlatform || null,
          groupLinkId:     link.id,
          sourcePlanId:    wixEvent.planId || null,
          units,
          linkUrl:         link.linkUrl || null,
          qrImageBase64:   link.qrImageBase64 || null,
          qrImageUrl:      link.qrImageUrl || null,
          qrImageMime:     link.qrImageMime || null,
          validFrom:       wixEvent.startDate || null,
          validUntil:      endDate,
        });
        log.info('grant.day_pass.link_created', {
          clientId: tenantId, memberId,
          platformMemberId: wixEvent.platformMemberId,
          mappingId: mapping.mappingId, hardwareGroupId: mapping.hardwareGroupId,
          groupLinkId: link.id,
          hasLink: !!link.linkUrl, hasQrImage: !!(link.qrImageBase64 || link.qrImageUrl),
          validUntil: endDate,
          stage: 'grant', result: 'success',
        });
      } catch (err) {
        log.warn('grant.day_pass.link_failed', {
          clientId: tenantId, memberId,
          platformMemberId: wixEvent.platformMemberId,
          mappingId: mapping.mappingId, hardwareGroupId: mapping.hardwareGroupId,
          statusCode: err.statusCode || null, code: err.code || null,
          stage: 'grant', result: 'failed',
        }, err);
        failed.push({ mapping, err });
      }
    }

    if (failed.length > 0 && assignments.length === 0) {
      throw failed[0].err;
    }
    if (failed.length > 0) {
      log.warn('grant.partial_failure', {
        clientId: tenantId, memberId,
        platformMemberId: wixEvent.platformMemberId,
        succeeded: assignments.length,
        failed: failed.length,
        failedGroups: failed.map(f => f.mapping.hardwareGroupId),
        failureReasons: failed.map(f => f.err.code || 'group_link_failed'),
        stage: 'grant', result: 'failed',
      });
    }
    if (assignments.length > 0) {
      await logMemberAccessEvent({
        memberId,
        clientId: tenantId,
        eventType: 'provisioned',
        credentialType: 'qr',
        mappingId: assignments[0].mappingId,
        hardwareGroupId: assignments[0].hardwareGroupId,
      });
    }
    return { assignments, links };
  }

  /**
   * Looks up and decrypts the client-level hardware API key for revoke operations.
   */
  async _getClientApiKey(tenantId) {
    const result = await db.query(
      `SELECT hardware_api_key FROM connector_subscriptions
        WHERE client_id = $1 AND status = 'active' LIMIT 1`,
      [tenantId]
    );
    const enc = result.rows[0]?.hardware_api_key;
    if (enc) return decryptApiKey(enc);
    return null;
  }

  /**
   * DR-050 — billing honest on a real cancellation: flip these bill rows to 'cancelled'.
   * Shared by the normal plan cancel and the re-buy guard so both write bills the same way.
   * Callers decide which rows; this only skips rows already cancelled.
   * @returns {Promise<string[]>} ids actually flipped
   */
  async _cancelBillingRows(billingIds, tenantId, memberId, planId, wixEvent) {
    if (!billingIds || billingIds.length === 0) return [];
    const updateResult = await db.query(
      `UPDATE member_billing
       SET status = 'cancelled', updated_at = NOW()
       WHERE id = ANY($1) AND client_id = $2 AND status <> 'cancelled'
       RETURNING id`,
      [billingIds, tenantId]
    );
    const ids = updateResult.rows.map(r => r.id);
    if (ids.length > 0) {
      log.info('revoke.billing_cancelled', {
        clientId: tenantId, memberId, planId,
        billingIds: ids,
        syntheticSource: (wixEvent && wixEvent.syntheticSource) || null,
        stage: 'revoke', result: 'success',
      });
    }
    return ids;
  }

  async processRevoke(tenantId, memberId, hardwareUserId, roleAssignmentIds, hardwarePlatform, eventType, wixEvent) {
    log.info('revoke.start', {
      clientId: tenantId, memberId, eventType,
      platformMemberId: wixEvent.platformMemberId,
      stage: 'revoke', result: 'start',
    });

    const apiKey = await this._getClientApiKey(tenantId);

    switch (eventType) {

      case 'payment.failed': {
        // A day-pass-only buyer has no hardware user to suspend (single-payment
        // orders don't pause, but Wix could still emit one). Status flip only.
        if (!hardwareUserId) {
          log.warn('revoke.payment_failed.no_hardware_user', {
            clientId: tenantId, memberId,
            platformMemberId: wixEvent.platformMemberId,
            stage: 'revoke', result: 'skipped',
          });
          return 'disabled';
        }
        await hardwareAdapter.suspendAccess(
          hardwarePlatform, apiKey, hardwareUserId,
          `Payment failed on ${new Date().toISOString()}`,
          { clientId: tenantId }
        );
        await logMemberAccessEvent({
          memberId,
          clientId: tenantId,
          eventType: 'disabled',
        });
        return 'disabled';
      }

      case 'plan.cancelled':
      case 'booking.cancelled': {
        const sourceType = eventType === 'booking.cancelled' ? 'booking' : 'plan';
        const planId = wixEvent.planId || null;

        const raWithGroups = await db.query(
          `SELECT role_assignment_id, hardware_group_id, mapping_id, source_plan_id, source_type
           FROM member_access_sources
           WHERE access_id = $1`,
          [memberId]
        );

        // Member was never provisioned — no hardware assignments to remove.
        // Happens when a cancel fires before (or without) a successful grant,
        // e.g. Wix fires orderCancelled on a superseded order when a new one is created.
        if (raWithGroups.rows.length === 0 && roleAssignmentIds.length === 0) {
          const raw = wixEvent.rawEventType || '';
          const cancelledEventType = raw.includes('AutoRenew') || raw.includes('Canceled') || raw.includes('Cancelled')
            ? 'cancelled_by_member'
            : raw.includes('Ended') || raw.includes('Expired')
              ? 'cancelled_expired'
              : eventType === 'booking.cancelled'
                ? 'cancelled_booking'
                : 'cancelled_by_system';
          log.info('revoke.skipped.never_provisioned', {
            clientId: tenantId, memberId,
            platformMemberId: wixEvent.platformMemberId,
            eventType, rawEventType: raw, cancelledEventType, planId,
            stage: 'revoke', result: 'skipped',
          });
          // A sweep restart of a removal already under way (reconciliation.finish_removal) is no new
          // cancellation: no second history row — finalizeRevoke still runs after this.
          if (wixEvent.syntheticSource !== 'reconciliation.finish_removal') {
            await logMemberAccessEvent({
              memberId,
              clientId: tenantId,
              eventType: cancelledEventType,
            });
          }
          return 'inactive';
        }

        // Re-buy guard (2026-11-05 Couples, 2026-11-10 First Responder, 2026-12-07 Individual
        // lockouts). Door rows and bills are matched by PLAN below, so when a member re-bought
        // a plan they still held and Wix later cancelled the OLD order, the old order's cancel
        // took the new order's door and marked the new bill cancelled. A real Wix cancel names
        // its order: if the person still pays for this plan on another order, cancel only the
        // bills of the cancelled order, move its door rows onto the live order and leave Kisi
        // alone. Rule 1 — Wix paying is the source of truth. A sweep cancel (synthetic, no
        // order id) is unchanged: the sweep only sends one after both Wix reads show the
        // plan ended. The order id is stable across renewals, so this holds any cycle in.
        const cancelledOrderId = wixEvent.wixOrderId || null;
        if (sourceType === 'plan' && planId && cancelledOrderId && !wixEvent.synthetic) {
          const standardAdapter = require('../adapters/standard-adapter');
          const liveOrder = await standardAdapter.findOtherActiveOrderForPlan(
            { tenantId, accessId: memberId }, planId, cancelledOrderId, { requireHolderSeated: true }
          );
          // The other order's bill may be stale (the November lockouts left old orders'
          // bills 'active' after Wix cancelled them). Ask Wix before trusting it: a bill
          // Wix says is no longer ACTIVE never keeps a door. If Wix can't be read, keep
          // the local answer (a Wix outage never removes a door; the sweep re-checks).
          let wixSaysLive = null;
          if (liveOrder) {
            wixSaysLive = await require('./wix-order-live').isWixOrderActive(tenantId, liveOrder.wixOrderId);
            if (wixSaysLive === false) {
              log.warn('revoke.plan.other_order_bill_stale', {
                clientId: tenantId, memberId,
                platformMemberId: wixEvent.platformMemberId,
                planId, cancelledOrderId, staleOrderId: liveOrder.wixOrderId,
                stage: 'revoke', result: 'continue',
              });
              // Wix says that order ended: make its bill honest too (DR-050), so it can't
              // show as a paid plan or be offered to the guard again.
              const stale = await db.query(
                `SELECT id FROM member_billing
                  WHERE client_id = $1 AND wix_order_id = $2 AND status = 'active'`,
                [tenantId, liveOrder.wixOrderId]
              );
              await this._cancelBillingRows(stale.rows.map(r => r.id), tenantId, memberId, planId, wixEvent);
            }
          }
          if (liveOrder && wixSaysLive !== false) {
            // Only the running cycle: months already paid stay 'completed'.
            const ownBills = await db.query(
              `SELECT mb.id FROM member_billing mb
                WHERE mb.client_id = $1 AND mb.wix_order_id = $2 AND mb.status = 'active'
                  AND mb.member_master_id = (SELECT member_master_id FROM member_access
                                              WHERE id = $3 AND client_id = $1)`,
              [tenantId, cancelledOrderId, memberId]
            );
            const cancelledBillIds = await this._cancelBillingRows(
              ownBills.rows.map(r => r.id), tenantId, memberId, planId, wixEvent
            );
            const moved = await standardAdapter.movePlanSourcesToBilling(
              memberId, tenantId, sourceType, planId, cancelledOrderId, liveOrder.billingId
            );
            log.info('revoke.plan.other_order_keeps_door', {
              clientId: tenantId, memberId,
              platformMemberId: wixEvent.platformMemberId,
              planId, cancelledOrderId, liveOrderId: liveOrder.wixOrderId,
              wixConfirmed: wixSaysLive === true,
              billsCancelled: cancelledBillIds.length, doorRowsMoved: moved,
              stage: 'revoke', result: 'skipped', reason: 'other_order_still_paying',
            });
            return 'unchanged';
          }
        }

        // DR-050 — capture the billing row(s) this specific plan-cancellation touches
        // BEFORE the source rows are deleted below. Scoped identically to the DELETE
        // (source_type + source_plan_id) so a cancel on one plan never flips billing
        // status for the person's other, still-active plans.
        // A plan.cancelled names a Wix plan; the rows for it are 'plan' or (OB-98) 'day_pass'.
        const billingSourceTypes = sourceType === 'plan' ? ['plan', 'day_pass'] : [sourceType];
        const billingRowsResult = await db.query(
          `SELECT DISTINCT mas.billing_id
           FROM member_access_sources mas
           WHERE mas.access_id = $1
             AND mas.source_type = ANY($2::text[])
             AND COALESCE(mas.source_plan_id, '') = COALESCE($3, '')
             AND mas.client_id = $4
             AND mas.billing_id IS NOT NULL`,
          [memberId, billingSourceTypes, planId, tenantId]
        );
        const billingIds = billingRowsResult.rows.map(r => r.billing_id);

        // OB-201: defense-in-depth client_id filter (A9 hardening — client_id NOT NULL FK CASCADE).
        // ONE statement shared by the role and day-pass branches below — the DR-023
        // write-count ratchet pins this file at exactly one member_access_sources DELETE.
        const deleteSourceRow = (groupId, rowSourceType, rowPlanId) => db.query(
          `DELETE FROM member_access_sources
           WHERE access_id = $1
             AND hardware_group_id = $2
             AND source_type = $3
             AND COALESCE(source_plan_id, '') = COALESCE($4, '')
             AND client_id = $5`,
          [memberId, groupId, rowSourceType, rowPlanId, tenantId]
        );

        for (const row of raWithGroups.rows) {
          const { role_assignment_id: raId, hardware_group_id: groupId } = row;

          // Day pass (OB-98 / OB-251): the credential is a Kisi group link, not a role
          // assignment. A link is never shared across plans, so it goes outright — no
          // remaining-count gate — and only when it belongs to the plan this event
          // names. Kisi DELETE runs BEFORE the row DELETE: it is 404-idempotent, so a
          // crash between the two leaves a row to retry from, never an orphaned live
          // link. A 'pending_hardware' claim row (no link id yet) is just dropped.
          if (row.source_type === 'day_pass') {
            if (!_dayPassRowMatches(row.source_plan_id, planId, wixEvent.wixOrderId || null)) continue;
            if (raId) {
              await hardwareAdapter.deleteGroupLink(hardwarePlatform, apiKey, raId, { clientId: tenantId });
            }
            await deleteSourceRow(groupId, 'day_pass', row.source_plan_id);
            log.info('revoke.day_pass.link_deleted', {
              clientId: tenantId, memberId,
              platformMemberId: wixEvent.platformMemberId,
              hardwareGroupId: groupId, groupLinkId: raId || null,
              planId: row.source_plan_id || null,
              syntheticSource: wixEvent.syntheticSource || null,
              stage: 'revoke', result: 'success',
            });
            continue;
          }

          // Kisi BEFORE the row DELETE, same as the day-pass branch above. The other way
          // round, a Kisi timeout left no row: the BullMQ retry found nothing to revoke and
          // completed while the role stayed live (2026-10-19 review H1). removeRole is
          // 404-idempotent, so a retry that repeats it is safe. "Remaining" therefore counts
          // the sources this cancel will NOT delete — what the DELETE below leaves behind.
          // Day-pass rows never keep a permanent group open — a bearer link is not a seat.
          const remaining = await db.query(
            `SELECT COUNT(*) AS cnt FROM member_access_sources
             WHERE access_id = $1 AND hardware_group_id = $2 AND source_type <> 'day_pass'
               AND NOT (source_type = $3 AND COALESCE(source_plan_id, '') = COALESCE($4, ''))`,
            [memberId, groupId, sourceType, planId]
          );

          const remainingCount = parseInt(remaining.rows[0].cnt, 10);
          if (remainingCount > 0) {
            log.info('revoke.group.skipped', {
              clientId: tenantId, memberId,
              platformMemberId: wixEvent.platformMemberId,
              hardwareGroupId: groupId, remainingSources: remainingCount,
              stage: 'revoke', result: 'skipped', reason: 'other_sources_active',
            });
          } else {
            await hardwareAdapter.removeRole(hardwarePlatform, apiKey, raId);
          }

          await deleteSourceRow(groupId, sourceType, planId);
        }

        // Fallback: legacy member with no member_role_assignments rows
        if (raWithGroups.rows.length === 0 && roleAssignmentIds.length > 0) {
          log.warn('revoke.legacy_fallback', {
            clientId: tenantId, memberId,
            platformMemberId: wixEvent.platformMemberId,
            roleAssignmentCount: roleAssignmentIds.length,
            stage: 'revoke', result: 'retry',
          });
          for (const raId of roleAssignmentIds) {
            await hardwareAdapter.removeRole(hardwarePlatform, apiKey, raId);
          }
        }

        {
          const _firstRa = raWithGroups.rows[0] || {};
          await logMemberAccessEvent({
            memberId,
            clientId: tenantId,
            eventType: 'revoked',
            mappingId: _firstRa.mapping_id || null,
            hardwareGroupId: _firstRa.hardware_group_id || null,
          });
        }

        // DR-050 — billing honest on a real cancellation. Orthogonal to DR-051's
        // holder_seated (seated?): status here answers "still paying, per Wix?". Only
        // flips on a genuine plan/booking end (real webhook, or reconcileMember's
        // Wix-verified zero-active-subs case) — never on a holder self-release or
        // sub-member removal, where the plan is still active on Wix.
        if (billingIds.length > 0 && _isGenuineBillingCancellation(wixEvent)) {
          await this._cancelBillingRows(billingIds, tenantId, memberId, planId, wixEvent);
        } else if (billingIds.length > 0) {
          log.info('revoke.billing_status_preserved', {
            clientId: tenantId, memberId, planId,
            reason: wixEvent.synthetic ? 'seat_change_not_cancellation' : 'no_billing_rows',
            syntheticSource: wixEvent.syntheticSource || null,
          });
        }

        return 'inactive';
      }

      case 'member.deleted': {
        // The person is gone from Wix: take away every door AccessSync gave them — each
        // source row's role assignment, or its day-pass group link. Kisi first, then
        // completeRevoke('deleted') clears the rows; both calls are 404-idempotent, so a
        // retry after a Kisi timeout repeats them safely.
        //
        // The Kisi user is NOT deleted here. queue-worker runs finalizeRevoke for 'deleted'
        // as it does for a cancellation: Layer A (source_tag — OB-125, AccessSync deletes
        // only users it created), guards D/E, and the DR-045 refusals (config_alert_log row,
        // no retry), then the PII purge. This used to call deleteUser directly with no
        // removeRole first: a guard refusal carried no statusCode, so the job retried,
        // dead-lettered with generic copy and rolled the member back to 'active' with the
        // door still open; on success the finalize was skipped and the PII kept (2026-10-26
        // audit).
        const granted = await db.query(
          `SELECT DISTINCT role_assignment_id, source_type
           FROM member_access_sources
           WHERE access_id = $1 AND role_assignment_id IS NOT NULL`,
          [memberId]
        );
        for (const { role_assignment_id: raId, source_type: rowSourceType } of granted.rows) {
          if (rowSourceType === 'day_pass') {
            await hardwareAdapter.deleteGroupLink(hardwarePlatform, apiKey, raId, { clientId: tenantId });
          } else {
            await hardwareAdapter.removeRole(hardwarePlatform, apiKey, raId);
          }
        }
        {
          await logMemberAccessEvent({
            memberId,
            clientId: tenantId,
            eventType: 'deleted',
          });
          const _actor = getActor() || {};
          const _tid   = getTraceId() || null;
          await db.query(
            `INSERT INTO config_alert_log (client_id, alert_type, hardware_ref, trace_id, actor_type, actor_id)
             VALUES ($1, 'member_deleted_review', $2, $3, $4, $5)`,
            [tenantId, hardwareUserId || wixEvent.platformMemberId, _tid, _actor.type || null, _actor.id || null]
          );
        }
        return 'deleted';
      }

      default: {
        const err = new Error(`Unknown revoke event type: ${eventType}`);
        err.code = 'REVOKE_UNKNOWN_EVENT';
        log.error('revoke.unknown_event_type', {
          clientId: tenantId, memberId,
          platformMemberId: wixEvent.platformMemberId,
          eventType,
          stage: 'revoke', result: 'failed',
        }, err);
        throw err;
      }
    }
  }
}

module.exports = new GrantRevokeLogic();
