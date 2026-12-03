# EVENT_REGISTRY.md — AccessSync Log Event Taxonomy
**Governed by:** DR-038  
**Owner:** NOVA / KEEPER  
**Format:** `namespace.action[.qualifier]`

Every log event emitted by `log.*()` in production code is listed here.
New events require an entry before shipping. Events without entries are flagged by the no-raw-console P3 test.

**Persistence behavior:** see `core/EVENT_REGISTRY.json` for per-event overrides (OB-176, locked 2026-05-26). Default is level-based — `warn`/`error`/`critical` persist to `diagnostic_log`, `info`/`debug` do not. JSON entries flip individual events either direction.

---

## Namespaces

| Prefix | Service |
|---|---|
| `grant.*` | grant-revoke.js — provisioning grant path |
| `revoke.*` | grant-revoke.js — provisioning revoke path |
| `queue.*` | queue-worker.js — BullMQ job lifecycle |
| `adapter.*` | standard-adapter.js — L3 state and identity management |
| `hw.*` / `hardware.*` | hardware-adapter.js — hardware platform calls |
| `kisi.*` | kisi-connector.js — Kisi API calls |
| `wix.*` | wix-connector.js / wix-adapter.js / wix-plans-api.js |
| `hmac.*` | hmac-monitor.js — HMAC failure detection |
| `webhook.*` | webhook-processor.js — inbound webhook handling |
| `retry.*` | retry-engine.js — dead-letter and retry |
| `member.*` | member-sync-api.js — member access query |
| `reconcile.*` | reconciliation.js — drift detection and repair |
| `operator.*` | operator API routes |
| `admin.*` | admin server lifecycle |
| `logger.*` | logger internals (diagnostic_log write failures) |
| `activity.*` | activity.js middleware write failures |

---

## Grant / Revoke Events

| Event | Level | Description |
|---|---|---|
| `grant.role.source_exists` | info | OB-47: Member already has access from another source for this group — hardware call skipped, source row recorded |
| `grant.role.reused` | info | Idempotency guard hit: role assignment reused from prior grant (same mapping retry or shared group) |
| `grant.role.time_limit_not_applied` | warn | New plan is time-limited but group already has a permanent role assignment — time limit silently dropped |
| `grant.role.assigning` | info | Hardware assignRole call about to be made |
| `grant.group_not_found` | warn | Hardware group 404 — group flagged, member gets partial access. Since Phase 1 (2026-09-10) only after `getUserById` confirms the member's Kisi user still exists (see `grant.user_gone` / `grant.not_found_ambiguous`). |
| `grant.user_gone` | warn | Phase 1 (2026-09-10, I-6) — `assignRole` 404'd and `getUserById` returned null: the member's **Kisi user** is gone, not the door group. The group is NOT flagged (`plan_mapping_groups.health_status` untouched, no `group_not_found` alert). Fix round (F3): a **partial failure** of that one mapping, recorded as `HARDWARE_USER_GONE` (statusCode 404); no further `assignRole` is made on the same door-system account (each would 404 the same way — those mappings are recorded as `user_gone` without a call), but the loop continues, so a later mapping satisfied by the OB-47 reuse path is still collected. The job returns whatever was collected (HEAD's partial-success rule, `grant.partial_failure`) and throws `HARDWARE_USER_GONE` only when **nothing** was collected (statusCode 404 → dead-lettered, no retries). Context: `{ clientId, memberId, hardwareUserId, platformMemberId, mappingId, hardwareGroupId, collectedSoFar, stage, result }`. |
| `grant.not_found_ambiguous` | warn | Phase 1 (2026-09-10, I-6) — `assignRole` 404'd and the follow-up `getUserById` threw (`reason: 'user_lookup_failed'`, `lookupErrorCode`) or returned neither null nor an object (`reason: 'user_lookup_unexpected_result'`). Fail-safe: the group is NOT flagged — a door is never hidden from every member on an ambiguous 404. Fix round (F3): a **partial failure** of that one mapping (the original 404 is recorded); the loop continues and the other groups are still attempted, as at HEAD. The job throws the original 404 only when nothing at all was collected. Context adds `collectedSoFar`. |
| `grant.assignee_missing_user_present` | warn | 2026-10-16 — `assignRole` failed with Kisi 422 `{"errors":{"assignee":["must exist"]}}` (Kisi's answer for a deleted user, not 404 — trace 8c92ad90) but `getUserById` found the user. Contradictory, so that mapping is recorded as a partial failure and the group is NOT flagged — a 422 never means the group is gone. A 422 assignee answer with the user confirmed gone goes the `grant.user_gone` route (`HARDWARE_USER_GONE`, statusCode 422). Context matches `grant.user_gone`. |
| `grant.role.conflict_unresolved` | warn | Phase 1 fix round (2026-09-10, F4 / P-4) — `assignRole` threw `KISI_ROLE_CONFLICT_UNRESOLVED` (Kisi answered 409 "already assigned", but the adapter's recovery read found no matching user + group + `group_basic` assignment — see `kisi.role.conflict_unresolvable`). A **partial failure** of that one mapping: the group's health is NOT touched (the door is fine) and `getUserById` is not called; the loop continues. If every mapping fails, the job throws the first recorded failure — HEAD's all-failed path (statusCode 409 → 4xx → dead-lettered, not retried), no new status transition. Any other error, including a raw 409 without this code, still throws immediately. Context: `{ clientId, memberId, hardwareUserId, platformMemberId, mappingId, hardwareGroupId, collectedSoFar, stage, result }`. |
| `grant.partial_failure` | warn | Some groups succeeded, some failed — partial access granted. Since the Phase 1 fix round (2026-09-10) context adds `failureReasons` (one per failed group, ∈ `group_not_found`, `user_gone`, `not_found_ambiguous`, `role_conflict_unresolved`). |
| `grant.log.skipped_duplicate` | info | All role assignments reused — no member_access_log INSERT (Wix multi-fire dedup) |
| `revoke.start` | info | Revoke job started |
| `revoke.skipped.never_provisioned` | info | Cancel fired before grant completed — no hardware assignments to remove |
| `revoke.group.skipped` | info | Revoke for this group skipped — other active sources still hold access |
| `revoke.legacy_fallback` | warn | No member_role_assignments rows — falling back to legacy role_assignment_id from member_access_state |
| `revoke.unknown_event_type` | error | Unrecognised eventType on revoke path |
| `revoke.billing_cancelled` | info | **PERSISTED (DR-054).** DR-050: member_billing.status flipped to 'cancelled' on a genuine Wix plan/booking end. Money-state change — must be auditable. |
| `revoke.billing_status_preserved` | info | **PERSISTED (DR-054).** DR-050: billing deliberately left active because the revoke was a seat change (holder release / sub-member removal), not a real cancellation. Explains "why does billing still say active". |

---

## Queue Worker Events

| Event | Level | Description |
|---|---|---|
| `queue.job.start` | info | Job dequeued from BullMQ and processing started |
| `queue.job.member_busy_parked` | info | Another job for the same (client × person) holds the per-member lock (2026-10-15 — Wix's 3-4 webhooks per purchase used to run side by side and call Kisi up to 7×). The job is re-queued via `job.moveToDelayed` + `DelayedError` ~1 s later without spending a retry attempt. Context: `{ heldBy, retryInMs }`. Suppressed (DR-054) — per-job breadcrumb; the evidence it works is one `provisioned` row per purchase. |
| `queue.job.complete` | info | Job completed successfully |
| `queue.grant.complete` | info | **PERSISTED via EVENT_REGISTRY.json override.** Final success line for a grant — fires after member_access status flip in_flight→active. Closes the trace timeline. |
| `queue.job.failed` | error | Job failed — includes lastStep and error details |
| `queue.job.missing_trace_id` | error | Job payload has no traceId — rejected before processing (enforcement gate) |
| `queue.grant.plan_unknown` | warn | No active plan mappings found for this planId |
| `queue.grant.user_gone_recreating` | warn | 2026-10-16 — `processGrant` threw `HARDWARE_USER_GONE` (the cached `member_access.hardware_user_id` points at a deleted Kisi user). `_processGrantRecoveringUser` runs `resolveIdentity(force)` once — find-or-create, OB-80 purge on an id change — then `processGrant` once more. Hard cap: two `processGrant` calls per job; same id back → original error rethrown; null → parked `pending_identity`. Context: `{ clientId, memberId, eventId, platformMemberId, staleHardwareUserId, stage, result }`. |
| `queue.grant.user_recreated` | warn | 2026-10-16 — the recreate above succeeded: a new Kisi user was found or created and the second `processGrant` assigned the doors. Warn on purpose (persists, and a recreated door-system user is worth an operator's eye). Context adds `newHardwareUserId`, `assignments`. |
| `queue.grant.no_api_key` | warn | No hardware API key configured for this client/location |
| `queue.grant.pending_start` | info | Grant parked as pending_start — plan has future start date |
| `queue.revoke.skip.no_identity` | info | Revoke skipped — member has no identity record |
| `queue.revoke.holder_lapse.cascade_queued` | info | **PERSISTED via EVENT_REGISTRY.json override.** Wix ended a plan holder's order (`plan.cancelled`, not synthetic) and one active seat on that plan (sub-member with a source row on the same `source_plan_id`) was marked `removing` and queued its own synthetic per-plan revoke (`syntheticSource: holder_lapse.cascade`). One row per seat: `{ holderPlatformMemberId, subAccessId, subPlatformMemberId, planId, jobId, seatTraceId }`. Added 2026-10-15 — before this the seats were left to the observation-only sweep and kept the door indefinitely. |
| `queue.revoke.holder_lapse.cascade_disabled` | info | **PERSISTED via EVENT_REGISTRY.json override.** `HOLDER_LAPSE_CASCADE=off` kill switch is set: a holder's plan ended and its seats were deliberately NOT queued. |
| `queue.revoke.holder_lapse.seat_skipped` | warn | A seat on the ended plan is not `active` / has no hardware user / its source row is not `active` (pending, failed): nothing to take back from the door system, so it is left for the Member Hub or sweep. Context: `{ subStatus, sourceStatus, hasHardwareUser }`. |
| `queue.revoke.holder_lapse.cascade_failed` | error | One seat's `markSubMemberRemoving` or queue add threw; the other seats and the holder's own revoke still proceed. The seat stays at whatever state it reached — check `subStatus` and re-run from the Member Hub. |
| `queue.pause.holder_cascade_queued` | info | **PERSISTED via EVENT_REGISTRY.json override.** 2026-12-03 — Wix paused a plan holder's order (`orderPaused` → `payment.failed`) and one active seat on that plan was queued its own synthetic per-plan pause (`syntheticSource: holder_pause.cascade`). Nobody is marked removing. One row per seat: `{ holderPlatformMemberId, subAccessId, subPlatformMemberId, planId, jobId, seatTraceId }`. |
| `queue.resume.holder_cascade_queued` | info | **PERSISTED via EVENT_REGISTRY.json override.** 2026-12-03 — Wix resumed a plan holder's order (`orderResumed` → `payment.recovered`, or the sweep's resume repair) and one seat the pause had locked was queued its own synthetic per-plan resume (`syntheticSource: holder_resume.cascade`). |
| `queue.pause.holder_cascade_disabled` / `queue.resume.holder_cascade_disabled` | info | **PERSISTED.** `HOLDER_PAUSE_CASCADE=off` kill switch is set: the holder was paused or resumed and the seats deliberately were not. |
| `queue.pause.holder_cascade_seat_skipped` / `queue.resume.holder_cascade_seat_skipped` | info | Not persisted (breadcrumb). A seat with nothing to lock or unlock: no Kisi user yet, not active (pause), or not paused by a plan pause (resume). |
| `queue.pause.holder_cascade_failed` / `queue.resume.holder_cascade_failed` | error | One seat's queue add threw; the other seats and the holder's own job still proceed. |
| `revoke.payment_failed.other_plan_keeps_access` | info | **PERSISTED.** 2026-12-03 — a plan was paused but the member still has another active plan (or booking), so their Kisi user stays on: suspend is per user, not per door. The paused plan's rows are marked `failed` / `plan_paused` (targetStatus `plan_paused`). `{ planId, pausedSources, otherActiveSources }`. |
| `queue.grant.reenabled_paused_user` | info | **PERSISTED.** 2026-12-03 — a grant landed for a member who has a plan paused (another plan bought, or the paused plan paying again in Wix), so the Kisi user the pause suspended was turned back on. |
| `queue.grant.recovered.nothing_to_restore` | info | **PERSISTED.** 2026-12-03 — a resume (`payment.recovered`) found no paused rows on that plan and no other active plan, so the Kisi user was left as it is (a repeat resume, or a location that is still switched off). |
| `queue.revoke.suspended_paused_remaining` | info | **PERSISTED.** 2026-12-03 — a plan ended while another plan of the member is paused: the Kisi account is kept for that plan's resume, and the user is suspended now since nothing active is left. |
| `adapter.finalize_revoke.kept_plan_paused` | info | **PERSISTED.** 2026-12-03 — finalizeRevoke did not delete the Kisi user or purge PII because the member still has a plan paused in Wix (`reason: plan_paused_remaining`). |
| `reconciliation.resume_repair_queued` | info | **PERSISTED.** 2026-12-03 — the sweep found a member PAYING again in Wix for a plan whose door (theirs or a seat's) is still paused, and queued the missed resume (`syntheticSource: reconciliation.resume_repair`). Kill switch `RECONCILE_RESUME_REPAIR=off`. |
| `reconciliation.resume_repair_failed` | error | The resume-repair read or queue add threw for one (member, plan); the sweep carries on and tries again next run. |
| `queue.unknown_job_name` | warn | Job name not in known set (grant/revoke) |
| `queue.grant.parked.no_mapping` | info | **PERSISTED (DR-054).** Member paid but their plan isn't mapped to any hardware group — parked, **no access granted**. One of the two "paid but locked out" outcomes. |
| `queue.grant.parked.no_api_key` | info | **PERSISTED (DR-054).** Member paid but the client has no hardware API key saved — parked, **no access granted**. The other "paid but locked out" outcome. |
| `queue.grant.lock_acquired` | info | Suppressed (DR-054) — per-job breadcrumb: in_flight lock taken |
| `queue.grant.identity_resolved` | info | Suppressed (DR-054) — per-job breadcrumb: hardware user identity resolved |
| `queue.grant.mappings_resolved` | info | Suppressed (DR-054) — per-job breadcrumb: plan mappings looked up |
| `queue.grant.hardware_calls_complete` | info | Suppressed (DR-054) — per-job breadcrumb: all hardware calls finished, about to write state |

---

## Standard Adapter Events

| Event | Level | Description |
|---|---|---|
| `adapter.no_identity` | warn | Revoke path — no member_identity row found, skipping |
| `adapter.no_access_state` | warn | Revoke path — no member_access_state row found, skipping |
| `adapter.identity_cache_hit` | info | hardware_user_id resolved from DB cache |
| `adapter.identity_found` | info | Hardware findUserByEmail returned an existing user |
| `adapter.identity_creating` | info | No existing hardware user — createUser call about to start |
| `adapter.identity_replaced` | warn | Resolved hardware_user_id differs from cached value — stale rows purged |
| `adapter.identity_dropped_after_finalize` | warn | 2026-10-16 — a grant reopened a `member_access` row whose status was `deleted` (DR-044 finalize deleted that Kisi user), so `resolveAndLock` dropped the dead `hardware_user_id` and `resolveIdentity` will find or create a live user. This line is the DR-044 lineage record of the dropped id. Context: `{ memberId, memberMasterId, tenantId, platformMemberId, droppedHardwareUserId, stage, result }`. |
| `adapter.identity.gate2_recovery_triggered` | warn | INVALID_HARDWARE_REQUEST: email missing — Gate 2 recovery ladder starting |
| `adapter.identity.gate2_recovered` | info | Email recovered successfully via Gate 2 |
| `adapter.identity.gate2_skipped` | warn | Gate 2 skipped — missing tenantId or platformMemberId |
| `adapter.identity.gate2_tier1_no_email` | warn | Wix Members API returned member record but no email |
| `adapter.identity.gate2_tier1_skipped` | warn | Tier 1 skipped — client missing source_api_key or source_site_id |
| `adapter.identity.gate2_tier1_failed` | error | Wix Members API call failed — proceeding to Tier 2 |
| `adapter.identity.gate2_tier2_failed` | error | DB cache email lookup failed |
| `adapter.identity.parked_pending_identity` | warn | Email unrecoverable — member parked as pending_identity |
| `adapter.identity.parked` | info | Member parked as pending_identity successfully |
| `adapter.identity.park_failed` | error | Failed to park member as pending_identity |
| `adapter.identity.gate2_cache_write_failed` | warn | Gate 2 email cache write to member_identity failed (non-fatal) |
| `adapter.identity.create_409_recovering` | info | Kisi answered 409 to createUser — a sibling grant job (duplicate Wix webhook) created the user a moment ago; re-querying by email to reuse its ID. **PERSISTED via EVENT_REGISTRY.json override.** Was `warn` until 2026-10-15. |
| `adapter.activity_update_failed` | warn | client_activity_summary increment failed (non-fatal) |
| `adapter.first_grant_no_email` | info | First grant email skipped — no notification_email configured |
| `adapter.first_grant_email_sent` | info | First grant welcome email sent successfully |
| `adapter.first_grant_email_error` | error | First grant welcome email send failed |
| `adapter.pending_hardware_failed` | error | Failed to set pending_hardware status |
| `adapter.lock_release_failed` | error | Failed to release in_flight lock |
| `adapter.not_paying.record_failed` | warn | Phase 1 (2026-09-10) — `recordNotPayingObservation` (3B strike clock on `member_access_sources.not_paying_*`) failed with a DB error other than 42703. Returns `{ recorded:false }`, never throws; the proposal is recorded with no strike, so it can never become removal-eligible. Context: `{ accessId, sourcePlanId, errorCode }`. |
| `adapter.not_paying.clear_failed` | warn | Phase 1 — `clearNotPayingObservation` (member PAYING again → reset the strike clock) failed with a DB error other than 42703. Returns `{ cleared:false }`, never throws; the clock stays as it was and is retried next sweep. Context: `{ accessId, sourcePlanId, errorCode }`. |
| `adapter.not_paying.columns_missing` | warn | Phase 1 — the strike-clock columns do not exist yet (Postgres 42703: `migrations/reconcile-not-paying-strike.sql` not applied). ONE warn per process. No clock is recorded or cleared, so no member can become removal-eligible for not paying. Context: `{ op: 'record'\|'clear', migration }`. |

---

## HMAC Monitor Events

| Event | Level | Description |
|---|---|---|
| `hmac.failure` | warn | Single HMAC verification failure recorded |
| `hmac.failure_spike` | warn | Failure threshold crossed (3 in 5 min) — alert sent |
| `hmac.monitor.internal_error` | error | Redis or internal error in hmac monitor. Until 2026-10-19 this fired on EVERY failure (the monitor called Redis commands on a config object, not a client) and no spike alert could ever send. |
| `hmac.alert.no_email` | warn | Spike detected but no notification email configured |
| `hmac.alert.sent` | info | HMAC spike alert email sent |
| `hmac.alert.send_failed` | error | HMAC spike alert email failed to send |
| `wix.webhook.ack_budget_exceeded` | warn | 2026-10-19 — dedup + enqueue of a Wix webhook had not finished within 1s, so Wix was answered 503 and will retry (its own timeout is 1.25s). The work keeps running; a late failure logs `wix.webhook.processing_error` with `afterAck: true`. Repeated rows mean the DB or Redis is slow. |
| `kisi.request.timeout` | error | 2026-10-19 — a Kisi API call did not answer within 15s and was abandoned (`HARDWARE_API_ERROR`), so the job fails and BullMQ retries it instead of hanging past its 120s member lock. |

---

## Webhook Processor Events

| Event | Level | Description |
|---|---|---|
| `webhook.received` | info | Inbound webhook received and parsed |
| `webhook.dedup.skipped` | info | Event already processed — idempotency check passed |
| `webhook.enqueued` | info | Event enqueued to BullMQ |
| `wix.member.resolved` | info | Suppressed (DR-054) — Wix Members API returned an identity during the resolve ladder. Per-lookup breadcrumb; the parked/recovered outcomes carry the signal. |
| `wix.parse.event_type_normalized` | info | Suppressed (DR-054) — Layer 2 mapped a raw Wix event name onto a standard eventType. Fires on every inbound webhook. Since Phase 1 (2026-09-10) `orderAutoRenewCanceled` normalizes to `plan.autorenew_cancelled`, which is in neither `core/event-routing.js` list: the processor logs `webhook.unrecognised_type` and enqueues nothing (the order stays ACTIVE and paid until `orderEnded`). |
| `wix.orders.no_member_id` | warn | Phase 1 (2026-09-10, I-2) — `listOrdersClassified` skipped Wix orders with no `buyer.memberId`/`buyer.contactId` (they cannot be tied to a member). ONE warn per call. Context: `{ siteId, count }`. |
| `wix.orders_classified.fetch_failed` | error | Phase 1 — `listOrdersClassified` threw: an HTTP error, or a `WIX_PAGE_INTEGRITY` error (page without an `orders` array, duplicate order id, >200 pages). Rethrown — the sweep aborts that client fail-closed (`reconciliation.wix_fetch_failed`, alert `wix_api_unavailable`). Never returns a partial list. Context: `{ siteId, httpStatus }`. |

---

## Retry Engine Events

| Event | Level | Description |
|---|---|---|
| `retry.dead_letter` | error | Job moved to error_queue after exhausting retries |
| `retry.operator.notified` | info | Operator notification email sent for dead-lettered job |
| `retry.operator.notify_failed` | error | Operator notification email failed to send |

---

## Member Sync API Events

| Event | Level | Description |
|---|---|---|
| `member.access_status.ok` | info | Member access status returned successfully |
| `member.access_status.no_identity` | info | Member has no identity record — returned empty access array |
| `member.access_status.jwt_invalid` | warn | JWT verification failed on member status request |

---

## Kisi Adapter Events (OB-152, OB-153)

| Event | Level | Description |
|---|---|---|
| `kisi.request` | debug | Outbound Kisi API request — every call logged with method + endpoint + retry attempt |
| `kisi.response.success` | debug | Successful 2xx response from Kisi |
| `kisi.response.error` | error / **info** | Non-2xx response from Kisi — full structured context (status, Kisi body code/message, mapped error code) before throw. **Demoted to `info` when the adapter layer is known to recover idempotently** (was `warn` until 2026-10-15 — at ~150/week per duplicate Wix webhook it was the largest line in diagnostic_log): HTTP 409 on POST `/role_assignments` (assignRole), HTTP 404 on DELETE `/role_assignments` (removeRole, OB-147), HTTP 409 on POST `/users` (createUser race). `recoverable: true` on these; **PERSISTED via EVENT_REGISTRY.json override** so the trace timeline keeps the recovery. Non-recoverable rows also carry `kisiBody` — the raw response (capped 1000 chars) — because Kisi's 422 bodies do not use `message` and the Sep 30 – Oct 5 dead-letter run was logged only as "Kisi 422: unknown". |
| `kisi.rate_limit.backoff` | warn | 429 response — sleeping before retry |
| `kisi.rate_limit.exhausted` | error | 429 retry budget exhausted (3 attempts) |
| `kisi.user.created` | info | New Kisi user created via createUser |
| `kisi.user.suspending` / `kisi.user.suspended` / `kisi.user.suspend_failed` | info / info / error | suspendAccess lifecycle (payment.failed flow). **PERSISTED (DR-045 step 1, 2026-10-26).** PATCHes `access_enabled:false` only — never notes. `suspending` carries `{ userId, reason, clientId }` |
| `kisi.user.enabling` / `kisi.user.enabled` / `kisi.user.enable_failed` | info / info / error | enableAccess lifecycle (payment.recovered flow). **PERSISTED (DR-045 step 1, 2026-10-26).** PATCHes `access_enabled:true` only — never notes |
| `kisi.user.renamed` | info | setUserName — display name set on an AccessSync-created Kisi user (name backfill) |
| `kisi.user.ownership_metadata_stamped` | info | stampOwnershipMetadata — DR-045 metadata marker written onto an existing Kisi user (scripts/kisi-ownership-migrate.js backfill) |
| `kisi.user.create_metadata_rejected` | warn | createUser — Kisi rejected the `metadata` field on POST /users; the user was created without it (access first, DR-045 step 1) and createUser then tries to stamp the label; if that fails too, see `kisi.user.create_metadata_missing` |
| `kisi.user.create_metadata_missing` | warn | DR-045 step 1 (2026-10-26) — createUser's POST /users response did not echo this client's metadata marker, and stamping it straight away (`stampOwnershipMetadata`) failed. The grant is NOT failed — the member's door works. Also writes `config_alert_log` `kisi_create_metadata_missing` (`hardware_ref` `kisi_user_id=<id> code=<code>`). Fix: `node scripts/kisi-ownership-migrate.js verify`. Context: `{ kisiUserId, clientId, code, statusCode, errorMessage }`. `kisi.user.created` carries `metadataEchoed`; a heal that worked shows as `kisi.user.ownership_metadata_stamped` in the same trace |
| `kisi.user.deleted` context | info | DR-045 step 1 (2026-10-26) — the persisted `kisi.user.deleted` now carries `ownershipSource` (`metadata` only since DR-045 phase 2; `notes` before it), like `kisi.user.deleting` (not persisted) already did: which DR-045 Layer B record the delete guard trusted. Counted by the DR-045 confidence scorecard |
| `kisi.user.deleting` / `kisi.user.deleted` / `kisi.user.delete_failed` | info / info / error | deleteUser lifecycle (member.deleted flow). Caller-side OB-125 source_tag guard required before invocation. |
| `kisi.user.delete_skipped_already_gone` | info | **PERSISTED (DR-054).** Kisi user already absent at delete time — idempotent no-op. Explains a delete that appears to have done nothing. |
| `kisi.user.delete_guard_check` | info | Suppressed (DR-054) — per-call breadcrumb: DR-045 delete guard evaluating before a deleteUser |
| `kisi.role.assigning` / `kisi.role.assigned` / `kisi.role.assign_failed` | info / info / error | assignRole lifecycle (grant flow) |
| `kisi.role.already_exists` | info | 409 on assignRole — idempotent success, existing assignment fetched |
| `kisi.role.recovery_succeeded` | info | **PERSISTED via EVENT_REGISTRY.json override.** Pairs with `already_exists` — fires once the existing role assignment ID is in hand. Closes the recovery story in the trace timeline. |
| `kisi.role.conflict_unresolvable` | warn | 409 on assignRole but existing record could not be retrieved. Since Phase 1 (2026-09-10) recovery reads `GET /role_assignments?user_id=…` and matches group + `group_basic` role + user client-side; context adds `candidateCount` and `reason` ∈ `no_matching_assignment`, `recovery_read_not_found` (the recovery read itself 404'd). Fix round (P-4): throws `KISI_ROLE_CONFLICT_UNRESOLVED` (statusCode 409, original 409 on `cause`, never `HARDWARE_RESOURCE_NOT_FOUND`) instead of the raw 409 — `core/grant-revoke.js` records that group as a partial failure (`grant.role.conflict_unresolved`). Any other recovery-read failure (5xx, 429, 401/403, network) propagates unchanged. |
| `kisi.user.find_no_exact_match` | warn | Phase 1 (2026-09-10, I-4) — `findUserByEmail` got results back but none whose email matches exactly (trimmed, case-insensitive). Returns null instead of blindly reusing `data[0]`, so the grant path creates/resolves the right user rather than attaching access to a lookalike account. Count only — no emails logged (DR-001). Context: `{ resultCount }`. |
| `kisi.page_integrity_failed` | warn | Phase 1 (I-4) — a Kisi bulk list (`listAllUsers`, `getManagedRoleAssignments`) returned a page that is not an array, repeated an id across pages, or exceeded the 100-page cap. Throws `KISI_PAGE_INTEGRITY` (`integrityReason` ∈ `non_array_page`, `duplicate_id`, `page_cap_exceeded`) — never returns a partial list. The sweep aborts the client (assignments) or skips Pass 3 (users). Fix round (F7): also `getRoleAssignmentsForUser` on a 2xx whose body is not an array (`non_array_page`, context adds `userId`, `bodyType`) — it used to be read as `[]` ("no other door"). Both callers fail closed: finalizeRevoke Guard D refuses the delete (`adapter.finalize_revoke.assignment_check_failed`) and DR-045 Layer C in `deleteUser` aborts before its DELETE. `[]` is returned only for an HTTP 404. Context: `{ endpoint, reason, … }`. |
| `kisi.role.removing` / `kisi.role.removed` / `kisi.role.remove_failed` | info / info / error | removeRole lifecycle (revoke flow) |
| `kisi.role.remove_skipped_already_gone` | info | OB-147: 404 on removeRole — role already gone, treated as idempotent success |
| `kisi.managed_assignments.fetched` / `kisi.managed_assignments.fetch_failed` | info / error | getManagedRoleAssignments — reconciliation Kisi-side data fetch. Since Phase 1 (2026-09-10) a failure **throws** (it used to return `[]`, which read as "nobody has a door"); the sweep aborts that client (`reconciliation.kisi_fetch_failed`). |
| `kisi.get_groups_no_key` / `kisi.get_groups_failed` | warn / error | getGroups — onboarding + plan-mapping dropdown fetch |
| `kisi.get_role_assignments_no_key` | warn | Reconciliation called without API key |
| `kisi.get_locks_no_key` / `kisi.get_locks_failed` | warn / error | getLocks — reconciliation door-lockdown sync |

Required context fields per event vary; minimum for adapter calls: identifying ID(s) (`userId`, `groupId`, `roleAssignmentId`), `statusCode` on errors. ALS auto-populates `trace_id`, `actor_type`, `actor_id`. No PII in Kisi event payloads — emails/names from member_identity are not included.

---

## Sub-Member Lifecycle Events (DR-044)

| Event | Level | Description |
|---|---|---|
| `member.sub_member.soft_deleted` | info | DR-044: Sub-member finalize succeeded — `sub_member_status='deleted'`, PII NULL'd. Atomic UPDATE matched expected `'removing'` prior state. Lands in `member_access_log` as `event_type='sub_member_soft_deleted'`. |
| `member.sub_member.soft_delete_idempotent_skip` | warn | DR-044: Finalize UPDATE matched 0 rows on a sub-member (plan_holder_id not NULL). Race or replay — already in terminal `'deleted'` state or never reached `'removing'`. Diagnostic only; not an error. |
| `adapter.finalize_revoke.delete_kisi_user_start` | info | OB-248: DR-044 finalize started for a member whose access just rolled up to `'inactive'`. About to call `hardwareAdapter.deleteUser`. |
| `adapter.finalize_revoke.complete` | info | **PERSISTED via EVENT_REGISTRY.json override.** OB-248: DR-044 finalize succeeded — Kisi user deleted (or was already gone), `member_access.status='deleted'`, all PII NULL'd on `member_master`. Trace-closing line for the revoke chain. |
| `adapter.finalize_revoke.already_deleted` | info | OB-248: idempotent — access was already at `status='deleted'`. No-op. |
| `adapter.finalize_revoke.access_still_active` | info | OB-248: skipped — `member_access.status` was not `'inactive'` (other sources still active for this person). No PII purge, no Kisi delete. |
| `adapter.finalize_revoke.access_missing` | warn | OB-248: skipped — `member_access` row no longer exists for the (memberId, tenantId) pair. Should never fire under normal operation. |
| `adapter.finalize_revoke.no_hardware_user` | info | OB-248: member never had a Kisi user (`hardware_user_id` NULL). DB-side finalize still runs (status→`deleted`, PII NULL). |
| `adapter.finalize_revoke.refused_unowned` | warn | OB-248: DR-045 Layer B refused — Kisi user has no AccessSync marker. Operator-side or pre-DR-045 user. PII NOT purged; access stays `'inactive'`. Surfaces to `config_alert_log` as `finalize_revoke_refused_unowned_user`. |
| `adapter.finalize_revoke.refused_cross_tenant` | warn | OB-248: DR-045 Layer B refused — marker exists but names a different client_id. Multi-tenant cross-talk attempt or stale marker. PII NOT purged. Surfaces to `config_alert_log` as `finalize_revoke_refused_client_mismatch`. |
| `adapter.finalize_revoke.refused_elevated` | warn | OB-248: DR-045 Layer C refused — user holds an elevated role (admin/manager/owner/place scope). Operator must demote first. PII NOT purged; access stays `'inactive'`. Surfaces to `config_alert_log` as `finalize_revoke_refused_elevated_role`. |
| `adapter.finalize_revoke.refused_foreign_source_tag` | warn | OB-248: Defense-in-depth Layer A — `member_master.source_tag` is not `'accesssync'`. Same disposition as `refused_unowned`. |
| `adapter.finalize_revoke.refused_shared_user` | warn | Phase 1 Guard E (2026-09-10, I-5) — another live `member_access` row (different id, status not `'deleted'`) points at the same `hardware_user_id`. Deleting the Kisi user would take that other person's access with it, so: no Kisi delete, PII NOT purged, access stays `'inactive'`. Returns `{ finalized:false, reason:'shared_hardware_user' }` (queue-worker logs it as a skipped finalize, no throw). Surfaces to `config_alert_log` as `finalize_refused_shared_user`. Context: `{ memberId, tenantId, hardwareUserId, otherAccessCount, otherAccessIds }`. |
| `adapter.finalize_revoke.refused_other_assignments` | warn | Phase 1 Guard D (I-5) — after the revoke, the Kisi user still holds ≥1 role assignment (door access AccessSync did not add). No Kisi delete, PII NOT purged, access stays `'inactive'`. Returns `{ finalized:false, reason:'user_has_other_assignments' }`. Surfaces to `config_alert_log` as `finalize_refused_other_assignments`. Context: `{ memberId, tenantId, hardwareUserId, assignmentCount }`. |
| `adapter.finalize_revoke.assignment_check_failed` | warn | Phase 1 Guard D (I-5) — the `getRoleAssignmentsForUser` lookup threw, returned a non-array, or the method is missing. Fail-closed (no delete, no purge) and, since 2026-10-26, rethrown: queue-worker parks the member at `'removing'` so the BullMQ retry finds them, and a lookup that keeps failing dead-letters (error_queue + operator email). It used to return `{ finalized:false, reason:'assignment_check_failed' }` with no alert, and the Kisi user and PII stayed silently. Context: `{ memberId, tenantId, hardwareUserId, statusCode, errorMessage }`. |
| `adapter.finalize_revoke.kisi_delete_failed` | error | OB-248: Kisi `deleteUser` threw an error other than the 3 guard refusals (network, 5xx, transient). Bubbles up to queue-worker → BullMQ retries the whole revoke job (idempotent — `completeRevoke` already committed). |
| `adapter.finalize_revoke.db_finalize_failed` | error | OB-248: Kisi delete succeeded but the DB UPDATE transaction (set `'deleted'` + NULL PII) failed. Rolled back. Bubbles up so the retry can re-attempt — Kisi delete itself is idempotent. |

Required context fields: `clientId`, `memberId`, `platformMemberId`, `stage='revoke'`, `result`. ALS auto-populates `trace_id`, `actor_type`, `actor_id`. No PII fields included (PII is NULL by the time these events fire, and was never in the event payload).

`member.sub_member.revoke_failed` is intentionally NOT a discrete event — revoke failures are captured by the existing failure pipeline (`error_queue` row + `diagnostic_log` rows from `retry-engine.js`). Sub-member soft-delete inherits this.

---

## Reconciliation Events

| Event | Level | Description |
|---|---|---|
| `reconcile.member.start` | info | Per-member reconcile started |
| `reconcile.member.complete` | info | Per-member reconcile complete — summary returned |
| `reconcile.member.no_identity` | info | No identity record — reconcile skipped |
| `reconcile.integrity.alert` | warn | Integrity issue detected — alert written to config_alert_log |
| `reconciliation.stale_reset` | warn | Stale `in_flight` member_access lock (>10 min) reset to `status='recovery_pending'`. Next reconcile sweep picks it up via `_fetchActionableRecords` and re-attempts the grant. Context: `{ stage, result, newStatus: 'recovery_pending' }`. (OB-202) |
| `reconciliation.sweep_start` | info | Suppressed (DR-054) — nightly sweep began. One per run; the per-client outcome events carry the useful signal. |
| `reconciliation.requeued` | info | Suppressed (DR-054) — sweep re-queued a member for reprocessing. Can fire in volume during a large sweep. Promote if a real diagnosis ever needs it. |
| `source_retry.run_start` | info | OB-240 source-retry-probe cron started — picking up `pending_hardware`/`pending_start` source rows for re-grant |
| `source_retry.run_complete` | info | OB-240 source-retry-probe cron complete — summary counts (candidates/succeeded/failed/exhausted/skipped) |
| `source_retry.candidate_found` | info | OB-240 probe selected a source row for retry — one log per candidate row, includes sourceId/clientId/accessId/hardwareGroupId/retryCount |
| `source_retry.success` | info | **PERSISTED via EVENT_REGISTRY.json override.** OB-240 probe succeeded — source row flipped `pending_*`→`active`, parent `member_access` status rollup recomputed |
| `source_retry.failed` | warn | OB-240 probe attempt failed (single attempt; retries remain). `retry_count` bumped, `failure_reason` written. `recoverable: true` flag set. |
| `source_retry.exhausted` | error | OB-240 probe attempt exhausted retries (`retry_count` reached 3). Source row flipped to `failed`; `error_queue` row INSERTed with `error_code='SOURCE_RETRY_EXHAUSTED'`. Operator-visible. |
| `source_retry.skipped_no_kisi_user` | warn | OB-240 probe skipped a source row because `member_master.hardware_user_id` is NULL — member never got a Kisi user. Different recovery path (identity resolution, not source retry). |
| `source_retry.row_unhandled_error` | error | OB-240 probe caught an unhandled error in the per-row retry block (defense-in-depth — should not normally fire). |
| `source_retry.fatal` | critical | OB-240 probe top-level crash — Railway Cron will surface non-zero exit. |
| `reconciliation.sub_member_holder_lapsed` | info | **PERSISTED via EVENT_REGISTRY.json override.** OB-247 Pass 1.5 — a sub-member's holder is no longer paying for the sub's plan. A synthetic `plan.cancelled` revoke has been queued for ONE of the sub-member's active source rows (one event per source). Context: `{ subAccessId, platformMemberId, sourcePlanId, jobId, traceId, sweepTraceId }`. **Not emitted in Phase 1 (2026-09-10):** the sweep is observation-only — holder lapses are recorded as proposals and held (`reconciliation.revokes_held`, alert `revoke_holder_lapse_pending`); this event returns when Phase 3b arms removal. |
| `reconciliation.sub_member_holder_lapsed_queue_failed` | error | OB-247 Pass 1.5 — failed to enqueue the synthetic revoke job for a specific sub-member source. Other source revokes in the same sweep are unaffected. Investigate BullMQ/Redis health. Unreachable in Phase 1 (2026-09-10) — the sweep enqueues no revokes. |
| `reconciliation.pass_1_5_complete` | info | OB-247 Pass 1.5 finished for a client. Reports `lapsedSubsFound` (count of sub-members whose holder is non-active) and `subMemberRevokesQueued` — since Phase 1 (2026-09-10) this counts revokes **proposed** across all source plans (field name kept for continuity); Phase 1 records and holds every one of them and enqueues none (`reconciliation.revokes_held`). Also reports `subsExamined`. The lapse test is Wix-based: the holder must have a PAYING plan with the sub's `source_plan_id` in either Wix read. Fix round (2026-09-10, F2): a lapse is proposed only when the **holder's** classification for that plan (best across both reads) is `ENDED` or `ABSENT`; a holder whose payment is `DECLINED` / `PENDING` / `UNKNOWN` — or who cannot be found — leaves the sub alone as `held_payment_state`, counted in the new `subsHeldPaymentState`. |
| `reconciliation.pass_1_5_failed` | error | OB-247 Pass 1.5 top-level error — query failed or unhandled exception. Sweep continues to Pass 2/3 for this client. |
| `reconciliation.pass_3_aborted_kisi_unavailable` | warn | OB-249 Pass 3 — `listAllUsers` threw. Outage short-circuit: Pass 3 aborts for this client; Pass 1, Pass 1.5, and the grant queue continue. Re-attempted next sweep. |
| `reconciliation.pass_3_skipped_unsupported_platform` | info | OB-249 Pass 3 — `hardware_platform !== 'kisi'` (Seam stub doesn't implement `listAllUsers`). Skipped, no action. |
| `reconciliation.kisi_user_disappeared_first_sighting` | info | OB-249 Pass 3 — bulk Kisi user-list missing this member's `hardware_user_id` for the FIRST sweep. Two-strike marker `kisi_user_disappeared_observed_at` set. No destructive action. |
| `reconciliation.kisi_user_disappeared_confirmed` | warn | **OB-249 Pass 3 — SECOND consecutive sweep with the member's Kisi user missing. Synthetic plan.cancelled queued per active source. Operator manually deleted the user in Kisi dashboard (or persistent Kisi failure).** **Not emitted in Phase 1 (2026-09-10):** the finding is recorded instead — `repair_pending` if the member is PAYING for that plan (alert `sweep_repair_pending`), else a held removal proposal. |
| `reconciliation.kisi_user_recovered` | info | OB-249 Pass 3 — the user that was previously marked missing is back in Kisi. Two-strike marker cleared (`kisi_user_disappeared_observed_at = NULL`). Transient outage or operator restored the user. |
| `reconciliation.role_assignment_drifted` | warn | **OB-249 Pass 3 — user exists in Kisi but one of our DB-active source rows is missing its expected `(user_id, group_id)` role assignment.** Operator removed a specific role via Kisi dashboard. Per-source synthetic plan.cancelled queued. A12 universe filter applied (only groups AccessSync manages). **Not emitted in Phase 1 (2026-09-10):** same routing as `kisi_user_disappeared_confirmed` — PAYING → `repair_pending`, otherwise a held removal proposal. |
| `reconciliation.pass_3_revoke_queue_failed` | error | OB-249 Pass 3 — BullMQ enqueue failed for a specific drift-derived revoke. Other Pass 3 revokes in same sweep unaffected. Investigate Redis health. Unreachable in Phase 1 (2026-09-10) — the sweep enqueues no revokes. |
| `reconciliation.role_drift_covered_by_elevated_role` | info | 2026-10-23 — Pass 3 found a member's `(Kisi user, door group)` assignment missing, but the user holds an org- or place-wide role (owner / administrator / place manager — `findElevatedAssignments`, the delete guard's Layer C detection) that opens every door. **Not a finding:** no `repair_pending`, no removal proposal. Persisted, once per access row per sweep. Context: `{ clientId, accessId, platformMemberId, hardwareUserId, elevatedRoles, sweepTraceId }`. |
| `reconciliation.elevated_role_check_failed` | warn | 2026-10-23 — the per-user Kisi role lookup behind `role_drift_covered_by_elevated_role` failed. Fail toward flagging: the drift stays a finding (`repair_pending` for a paying member). Context: `{ clientId, hardwareUserId, statusCode, code, traceId }`. |
| `reconciliation.pass_3_complete` | info | **PERSISTED (DR-045 step 1, 2026-10-26).** OB-249 Pass 3 finished for a client. Reports: `outage`, `totalKisiUsersFetched`, `disappearedFirstSighting`, `disappearedConfirmed`, `roleDrifted`, `roleDriftCoveredByElevatedRole` (2026-10-23 — drift skipped because the user is an owner / administrator; not counted in `roleDrifted`), `userRecovered`, `repairPending`. Since Phase 1 (2026-09-10) `disappearedConfirmed` and `roleDrifted` count **detections**, not enqueues; `repairPending` is how many of them belong to a member PAYING for that plan (a missing door → `repair_pending`, never a removal). |
| `reconciliation.revokes_held` | warn | Phase 1 (2026-09-10) — the sweep's single removal decision (`core/revoke-policy.js` `evaluateRemovals`) held this client's proposed removals. ONE event per client per sweep, whenever anything was proposed. Context: `{ clientId, reason, detail, dataSource, mode, observationOnly, heldCount, heldMembers, heldUnits, bySource, byDataSource, strikeReady, strikeClocksFrozen, sampleMemberKeys (≤10 platform member ids), traceId }`. `reason` ∈ `invalid_proposal`, `snapshot_unstable`, `mass_revoke` (anomalies — judged first even while paused: run `aborted` + ONE de-duplicated `config_alert_log` row `revoke_invalid_proposal` / `wix_snapshot_anomaly` / `revoke_batch_mass_revoke`), `observation_only` (Phase 1: removal is not armed, whatever the mode), and — once 3b arms it — `auto_revoke_off`, `dry_run`, `strike_pending`. `heldUnits` is what every cap counts (fix round P-1: a family — holder plus subs — is one unit). `strikeClocksFrozen` is true on an anomaly hold: that sweep neither advanced nor cleared any not-paying clock (fix round F5). `strikeReady` previews how many would clear the not-paying strike. Held removals are not lost — the next sweep re-derives any that are still true. **Nobody loses access in Phase 1.** |
| `reconciliation.payment_state_held` | warn | Phase 1 fix round (2026-09-10, F2) — members PAYING in neither Wix read whose best classification for that plan (for a sub-member: the holder's) is `DECLINED`, `PENDING` or `UNKNOWN`. A declined, pending or unrecognized payment is not a cancellation: each (member, plan) is recorded as a `reconciliation_proposal` row of kind `held_payment_state` (`hold_reason = 'payment_state_not_removable'`, no strike, no policy decision), is **never** proposed for removal, is left out of every removal population, and has any running not-paying clock cleared (skipped on an anomaly-held sweep). One de-duplicated `revoke_held_payment_state` alert per unit; no `sweep_removal_pending`. Suspension is Phase 4's job. ONE event per client per sweep. Context: `{ clientId, heldCount, heldUnits, bySource, byClassification, clocksCleared, strikeClocksFrozen, sampleUnitKeys (≤10), traceId }`. **Nobody loses access.** |
| `reconciliation.holder_seated_read_failed` | warn | Phase 1 fix round (2026-09-10, F12) — Pass 1 reads `member_billing.holder_seated` for a (member, plan) BEFORE its `cancelled → active` promotion, so a seat the holder released (DR-051, `holder_seated = false`) is never resurrected; the same value feeds the DR-051 seat self-heal (one read per (member, plan)). That read threw: the whole plan is skipped for this member this sweep — no promotion, no insert, no heal — and is left exactly as found. Context: `{ clientId, platformMemberId, planId, traceId }`. |
| `reconcileMember.hardware_fetch_failed` | warn | Phase 1 fix round (2026-09-10, F15) — the per-member re-check's `getManagedRoleAssignments` threw (HTTP error, `KISI_PAGE_INTEGRITY`) or returned a non-array. Nothing is queued or written: `reconcileMember` returns `action: 'hardware_unavailable'` with alert code `hardware_api_unavailable` and the plain-English detail "AccessSync couldn't reach the door system — no changes were made." Context: `{ clientId, memberId, hardwarePlatform, statusCode, code, traceId }`. |
| `reconciliation.revoke_held` | warn | A single automatic removal outside the sweep batch was skipped because `clients.auto_revoke_mode` is not `'on'` (`'off'`, `'dry_run'` — the migration default — or unreadable). Context: `{ path, reason, clientId, ... }`, `reason` ∈ `auto_revoke_off`, `dry_run`. `path` ∈ `holder_seat_release` (DR-051 seat self-heal skipped — the released seat is still not re-added; adds `platformMemberId`, `sourcePlanId`), `reconcile_member` (per-member re-check found no active plan but live door access and left it in place; adds `memberId`, `platformMemberId` — unreachable as written, at HEAD `c89b7c0` too: `reconcileMember` step 7a returns `needs_attention` first whenever 7b's condition holds; the gate stays so 7b can never fire unarmed). (The v2 `requeue` path is gone: error_queue revoke replays are now `reconciliation.requeue_skipped_revoke`.) |
| `reconciliation.revoke_queue_failed` | error | BullMQ enqueue failed for an approved Wix-absence (3B) removal in `_enqueueApprovedRevoke`. Per-item. Kisi-drift and holder-lapse failures keep their own events (`pass_3_revoke_queue_failed`, `sub_member_holder_lapsed_queue_failed`). Context: `{ clientId, platformMemberId, jobId, source, traceId }`. **Unreachable in Phase 1** — nothing calls `_enqueueApprovedRevoke`, and it refuses while observation-only (`reconciliation.revoke_enqueue_refused_observation_only`). |
| `reconciliation.requeue_skipped_unroutable` | warn | `_processRecordTargeted` found an error_queue event type that is neither a grant nor a revoke (`core/event-routing.js` → null). Skipped — never defaulted to a revoke (the pre-2026-09-10 code replayed `plan.started` as a revoke). Context: `{ memberId, platformMemberId, eventType }`. |
| `reconciliation.requeue_skipped_revoke` | warn | Phase 1 (2026-09-10) — error_queue replay is **grant-only**. The row's event type, or its payload's own `eventType`, routes to a revoke (a grant-labelled row carrying a revoke payload is replayed as neither). Skipped; the member keeps whatever access they have. Context: `{ memberId, platformMemberId, clientId, eventType, payloadEventType }`. |
| `reconciliation.requeue_skipped_not_paying` | warn | Phase 1 — a failed grant was not replayed because the member is not PAYING in this sweep's Wix read. `reason` ∈ `no_wix_read` (this client's Wix double read failed or did not run), `member_not_paying`, `plan_not_paying` (the event names a plan the member isn't paying for). Context: `{ memberId, platformMemberId, clientId, eventType, planId, reason }`. |
| `reconciliation.requeue_skipped_unreadable_payload` | warn | Phase 1 — the error_queue payload parsed to null, a primitive or an array: nothing to replay. Skipped. Context: `{ memberId, platformMemberId, eventType }`. |
| `reconciliation.requeue_record_failed` | warn | Phase 1 — one error_queue replay threw; caught per record so the rest of step 4, the digest and `last_sync_at` still run. Context: `{ memberId, clientId }`. |
| `reconciliation.kill_switch_read_failed` | error | Reading `clients.auto_revoke_mode` threw (e.g. `migrations/reconcile-auto-revoke-kill-switch.sql` not applied yet). Fail-closed to `'off'`: the DR-051 self-heal and `reconcileMember`'s per-member removal hold for that client; grants and the `reconciliation_run` audit row are unaffected. Context: `{ clientId }`. (Event name kept from the v2 boolean kill switch.) |
| `reconciliation.client_sync_skipped_locked` | warn | Phase 1 (2026-09-10) — `pg_try_advisory_lock(hashtext('reconcile:' \|\| clientId))` returned false: another sweep of this client is running (boot sweep, Railway cron, in-process scheduler and manual `/sync/run` can overlap). No run row opened, nothing changed; returns `skipped: 'locked'`. Context: `{ clientId, triggeredBy, traceId }`. |
| `reconciliation.client_lock_unavailable` | warn | Phase 1 — the advisory-lock **mechanism** failed (`db.getClient` missing/throwing, the lock query throwing or answering nonsense), as opposed to the lock being held. The sync PROCEEDS without the lock — harmless while the sweep enqueues no removals, and skipping would also skip grants. Phase 3b must fail closed here. Context: `{ clientId, errorCode, traceId }`. |
| `reconciliation.client_lock_release_failed` | warn | Phase 1 — `pg_advisory_unlock` threw (`reason: 'unlock_threw'`) or reported nothing held (`reason: 'not_held'`). The dedicated connection is destroyed instead of pooled, which ends the session and frees any lock. Context: `{ clientId, reason, errorCode }`. |
| `reconciliation.wix_reads_disagreed` | warn | Phase 1 — the two Wix reads (`_doubleReadDelayMs` apart) disagreed on who is PAYING for at least one member. PAYING in **either** read counts as paying, so a flapping member is never proposed for removal on one bad read. Large disagreement also makes the removal decision hold with `snapshot_unstable`. Context: `{ clientId, readDisagreement: { wix_orders, wix_bookings }, payingRead1, payingRead2, traceId }`. |
| `reconciliation.grant_skipped_seat_released` | info | Step 3A of the sweep skipped queueing a grant for a PAYING holder who released their own seat on that plan (DR-051, `member_billing.holder_seated=false`). Before this check the sweep re-queued that grant every run, Kisi refused it, and each refusal was an unactionable failed job. Not persisted (one per released holder per run). Context: `{ clientId, platformMemberId, planId, traceId }`. |
| `adapter.resolve_and_lock.committed` | info | **PERSISTED via EVENT_REGISTRY.json override.** Routine DIAG breadcrumb: the member row was locked and COMMITted (standard-adapter resolveAndLock). Was logged at warn, which counted ~60 "warnings" a day on the owner panel; info keeps it in diagnostic_log for the trace timeline without counting as a warning. |
| `adapter.resolve_and_lock.post_commit_verify` | info / warn | **PERSISTED via override.** Re-read of the member row after COMMIT. Info when the row is visible (normal); **warn** only if it is missing (a real anomaly). |
| `adapter.complete_grant.entry` | info | **PERSISTED via override.** completeGrant started (cycleIndex / isRenewal). Routine breadcrumb, downgraded from warn. |
| `adapter.complete_grant.lookup` | info / warn | **PERSISTED via override.** completeGrant looked up the member master row. Info when found; **warn** only if missing. |
| `wix.parse.unpaid_order_dropped` | info | **PERSISTED via override.** An order that is not (yet) paid was deliberately not granted (Layer 2, so no client id). Routine, downgraded from warn. |
| `admin.scheduler.day_pass_sweep_start` | info | Suppressed via override (2026-10-19 — 96 rows a day saying nothing the `_complete` row doesn't). In-process day-pass sweep tick started (admin/server.js). Downgraded from warn. |
| `admin.scheduler.day_pass_sweep_complete` | info | **PERSISTED via override.** In-process day-pass sweep tick finished. Downgraded from warn. The one persisted row per tick: it is the sweep's heartbeat. |
| `admin.scheduler.day_pass_sweep_armed` | info | **PERSISTED via override.** In-process day-pass sweep scheduler armed at boot. Downgraded from warn. |
| `kisi.user.created.full_response` | info | **NOT persisted** (`persist:false`). OB-245 diagnostic: full Kisi POST /users response. Carries the member's email, so it stays on stdout only (DR-001); downgraded from warn, which had been writing it to diagnostic_log. |
| `retry.notify.suppressed_repeat` | info | **NOT persisted.** A dead-lettered failure matched an existing error_queue row for the same member and problem (still open, or resolved in the last 24h and re-opened), so it only counted up and **no email was sent**. Context: `{ tenantId, errorCode, eventType }`. |
| `retry.notify.suppressed_same_cause` | info | **NOT persisted.** A new error_queue row was written but another member's row with the same cause was created for this client in the last hour, so the operator email was skipped (one rotated key or deleted door group fails every member at once). Context: `{ tenantId, errorCode, eventType }`. |
| `retry.resolve_stale_failed` | warn | Closing stale error_queue rows after a later success failed (housekeeping only; the job that triggered it is unaffected and the rows stay open). Context: `{ tenantId, errorCode }`. |
| `reconciliation.kisi_fetch_failed` | warn | Phase 1 — `getManagedRoleAssignments` threw (HTTP error or `KISI_PAGE_INTEGRITY`) or returned a non-array. Aborts the client's sync exactly like a Wix failure: no grants, no proposals, run row `aborted` (`abort_reason = 'hardware_api_unavailable'`), `config_alert_log` row `kisi_api_unavailable` (`hardware_api_unavailable` on a non-Kisi platform). Context: `{ clientId, hardwarePlatform, statusCode, code, traceId }`. |
| `reconciliation.active_source_census_failed` | warn | Phase 1 — the query listing active provisioned members and their source plans (3B + strike clocks + populations) threw. 3B proposes nothing and no strike clock is touched for that client this sweep. Context: `{ clientId, traceId }`. |
| `reconciliation.strike_clock_unavailable` | warn | Phase 1 — the not-paying strike columns do not exist yet (42703: `migrations/reconcile-not-paying-strike.sql` not applied). ONE warn per process. No clock is read, started or cleared, so nothing can become removal-eligible. Context: `{ clientId, migration }`. |
| `reconciliation.strike_read_failed` | warn | Phase 1 — reading the existing strike clocks failed with a non-42703 error. Every proposal carries no strike this sweep (never removal-eligible on it). After a non-anomaly decision the observations are still recorded (`COALESCE` keeps an existing clock's start, so this only ever makes a member look newer — never older); clocks of members PAYING again are not cleared this sweep; `held_payment_state` clocks are still cleared. Context: `{ clientId, errorCode }`. |
| `reconciliation.strike_clear_failed` | warn | Phase 1 — `standardAdapter.clearNotPayingObservation` threw for a (member, plan) PAYING again, or (fix round F2) for a `held_payment_state` (member, plan). The clock stays; retried next sweep. Context: `{ clientId, accessId, sourcePlanId }`. |
| `reconciliation.strike_record_failed` | warn | Phase 1 — `standardAdapter.recordNotPayingObservation` threw for a WIX_ABSENCE proposal (a primary PAYING in neither read, classified `ENDED` / `ABSENT`). Fix round (F5): observations are recorded only AFTER `evaluateRemovals`, and only when its decision is not an anomaly hold. The clock does not advance this sweep. Context: `{ clientId, accessId, sourcePlanId }`. |
| `reconciliation.proposal_population_mismatch` | warn | Phase 1 — some removal proposals' units (fix round P-1: `unitKey`, the holder for a sub-member) are not in their data source's population set or in the union. Should never fire (a caller bug in the population arithmetic). Diagnostic only — `evaluateRemovals` compares unit counts, so it holds the batch as `invalid_proposal` only if the proposals then outnumber a population; Phase 1 holds the batch either way. Context: `{ clientId, count, bySource, traceId }`. |
| `reconciliation.flush_ignored_observation_only` | warn | Phase 1 tripwire — `evaluateRemovals` returned a non-empty `flush` despite `observationOnly: true`. Ignored: Phase 1 has no flush loop, nothing is enqueued. Should never fire. Context: `{ clientId, flushCount, traceId }`. |
| `reconciliation.revoke_enqueue_refused_observation_only` | warn | Phase 1 tripwire — `_enqueueApprovedRevoke` was called while `SWEEP_OBSERVATION_ONLY` is true for a source that is not armed, and refused. Since 2026-10-15 an armed call (`{ armed: true }`) on an ENDED HOLDER_LAPSE proposal gets through, and since 2026-11-05 (Phase 3c) one on an ENDED WIX_ABSENCE proposal (`isArmedRemoval`, each behind its kill switch); anything else should never fire. Context: `{ clientId, source, platformMemberId, sourcePlanId, traceId }`. |
| `reconciliation.holder_lapse_armed` | info | **PERSISTED via EVENT_REGISTRY.json override.** Phase 3b, first arming (2026-10-15): this sweep judged its HOLDER_LAPSE + ENDED proposals with removal armed (`observationOnly: false`, same policy as everything else). One row per client per sweep that had any: `{ armed, queued, action, reason, detail, strikePending, mode }`. `queued` > 0 means seats were marked `removing` and their revokes reached the queue; `reason` says why not (`dry_run`, `auto_revoke_off`, `strike_pending`). Never fires in a sweep the whole batch held as an anomaly. |
| `reconciliation.holder_lapse_removal_failed` | error | An armed holder-lapse removal threw at `markSubMemberRemoving` or the queue add; the other seats proceed. Context: `{ subAccessId, platformMemberId, sourcePlanId }`. |
| `reconciliation.ended_plan_armed` | info | **PERSISTED via EVENT_REGISTRY.json override.** Phase 3c (2026-11-05): this sweep judged its WIX_ABSENCE + ENDED proposals — a member's own Wix order ended (since 3c also one plan of a member still paying for another) — with removal armed, in the same batch as the holder-lapse seats. One row per client per sweep that had any: `{ armed, queued, action, reason, detail, strikePending, mode }`. `queued` > 0: their revokes (`syntheticSource` `reconciliation.wix_not_paying` — DR-050 billing and the member "access ended" email allow-listed) reached the queue. Never fires in a sweep the whole batch held as an anomaly. Kill switch `RECONCILE_WIX_ABSENCE_REMOVAL=off`. |
| `reconciliation.ended_plan_removal_failed` | error | An armed ended-plan removal threw at the queue add; the others proceed. Context: `{ accessId, platformMemberId, sourcePlanId }`. |
| `reconciliation.door_check_complete` | info | **PERSISTED via EVENT_REGISTRY.json override.** Phase 3c door check, one row per client per sweep (6-hour or Manual Sync): `{ population, missing, doorsAdded, repairFailed, repairArmed, leftover, leftoverMembers, doorsRemoved, removalHoldReason, skippedStale, plansWithoutDoors, mode }`. `skippedStale` — doors not touched because the plan or member changed between the check and the action (`_doorStateNow`). `plansWithoutDoors` — plans that are on with no door rows (legacy, or a save mid-rewrite): left alone. `missing` — doors of a live plan a paying member on it lacks in Kisi (given through `grantMappingGroup`, the Plan Mapping path; kill switch `RECONCILE_DOOR_REPAIR=off`). `leftover` — doors a plan no longer has that Kisi still opens for a member (taken off through `revokeMappingSource`, Kisi first, C-4; only in mode `on`; kill switch `RECONCILE_DOOR_REMOVAL=off`). `removalHoldReason`: `anomaly_hold`, `dry_run`, `auto_revoke_off`, `kill_switch_off`, or `mass_revoke` (more than half the members — alert `sweep_door_removal_held`). |
| `reconciliation.alert_resolve_failed` | warn | Phase 3c — marking a sweep alert resolved after the sweep answered it (`sweep_repair_pending` once every missing door of that member was given back; `sweep_door_removal_held` once a sweep is under the cap) threw. The gym-decides held-removal alerts are never resolved by the sweep (their resolution starts a 30-day quiet window). Best-effort; the alert stays open. Context: `{ clientId, alertTypes }`. |
| `reconciliation.door_check_skipped` | info | Phase 3c — the door check did not run because Kisi's user list could not be read this sweep (Pass 3 outage, already warned as `reconciliation.pass_3_aborted_kisi_unavailable`). Nothing given or taken. Context: `{ clientId, reason }`. |
| `reconciliation.door_check_failed` | warn | Phase 3c — reading plans or source rows for the door check threw. Nothing given or taken this sweep; retried next sweep. Context: `{ clientId }`. |
| `reconciliation.removal_restarted` | info | **PERSISTED via EVENT_REGISTRY.json override.** Phase 3c: a member parked `removing` for over an hour with no source row left (the Kisi account delete failed after the doors came off, and its retries ran out) — the sweep queued the revoke the retry design re-runs (`syntheticSource` `reconciliation.finish_removal`, no plan, no member email): it finds the parked member and runs `finalizeRevoke` again behind the DR-045 guard. Mode `on` only; at most 3 restarts per member in 30 days (counted from these persisted rows), then it is left on the Errors page; kill switch `RECONCILE_FINISH_REMOVAL=off`. Context: `{ clientId, accessId, platformMemberId }`. |
| `reconciliation.removal_restart_failed` | error | Phase 3c — queueing that revoke threw; the member stays parked and is retried next sweep. Context: `{ clientId, accessId }`. |
| `reconciliation.parked_removals_read_failed` | warn | Phase 3c — reading the parked `removing` members threw. Nothing restarted this sweep. Context: `{ clientId }`. |
| `reconciliation.holder_lapse_strike_read_failed` | warn | The strike-history read (`reconciliation_proposal`, `_readHolderLapseStrikes`) failed; every seat is treated as having no clock this sweep — nothing is armed. Fail-closed. |
| `reconciliation.repairs_pending` | warn | Phase 1 — Pass 3 found PAYING members whose expected Kisi user or role assignment is missing (a missing door). Recorded as `repair_pending` (never a removal). Since Phase 3c (2026-11-05) the door check gives a missing door back in the same sweep: that row is recorded `decision='repaired'` and raises no alert; one de-duplicated `sweep_repair_pending` alert per member is raised only for what is still missing (Kisi refused the door — `hold_reason='repair_failed'` — or the Kisi user itself is gone). ONE event per client per sweep. Context: `{ clientId, repairCount, repairMembers, bySource, sampleMemberKeys, traceId }`. |
| `reconciliation.alert_write_failed` | warn | Phase 1 — the de-duplicated `config_alert_log` INSERT (`_insertAlertOnce`) threw. Never blocks the sweep. Context: `{ clientId, alertType }`. |
| `reconciliation.proposal_log_unavailable` | warn | Phase 1 — `reconciliation_proposal` does not exist yet (42P01: `migrations/reconcile-proposal-log.sql` not applied). ONE warn per process; the sweep carries on. Context: `{ clientId, migration }`. |
| `reconciliation.proposal_log_failed` | warn | Phase 1 — a batched `reconciliation_proposal` INSERT failed with another error. That chunk is not recorded; the sweep carries on. Log only — nothing reads the table to decide. Context: `{ clientId, runId, count, errorCode }`. |
| `kisi.list_users.fetched` | info | OB-249 — Kisi `listAllUsers` paginated through all users in the org. `totalUsers` count included. |
| `kisi.list_users_no_key` | warn | OB-249 — `listAllUsers` called without an API key. Returns empty array, no throw. |
| `kisi.list_users_failed` | error | OB-249 — Kisi bulk user-list paginate threw at some offset. Caller (Pass 3) catches and treats as outage. |

### Reconciliation Phase 1 — observation-only sweep (2026-09-10)

**The sweep removes no one.** Every removal path in `_syncClient` — 3B Wix absence (PAYING in
neither Wix read), Pass 3 Kisi-user-gone and role drift for non-paying members, Pass 1.5
holder lapse — pushes a *proposal*. One decision (`core/revoke-policy.js` v3
`evaluateRemovals`, called with `observationOnly: true`) holds them all, whatever
`clients.auto_revoke_mode` says, and there is no flush loop: `revoked` is always 0. Anomalies
are still judged first (validate → instability → mass cap), so a paused client still learns
its data looks wrong. Pass 3 findings for PAYING members are `repair_pending` (a missing
door), never a removal. Grants still run, but only for PAYING plans (an ACTIVE + UNPAID
order is never granted by the sweep).

Wix is read twice, `_doubleReadDelayMs` apart; PAYING in **either** read counts. Either Wix
read or the Kisi assignment read failing aborts the client (no grants, no proposals).

**Fix round (2026-09-10)** — what the sweep may propose, and how it is counted:

- **Only a cancellation is a removal candidate (F2 / P-2).** 3B and Pass 1.5 propose a
  (member, plan) only when its best classification across both reads (for a sub-member, the
  holder's) is `ENDED` or `ABSENT`, and pass it on the proposal as `classification`.
  `DECLINED`, `PENDING` and `UNKNOWN` become `held_payment_state` records instead: no strike,
  never proposed, not counted in any removal population, any running not-paying clock cleared,
  one `revoke_held_payment_state` alert per unit (`reconciliation.payment_state_held`).
- **Decision units (P-1).** Every proposal carries `unitKey` — the member for `WIX_ABSENCE`,
  the holder for `HOLDER_LAPSE`, the holder (sub-members) or the member for Kisi sources. The
  policy counts distinct units for its caps and checks, and every population is a count of
  units: `wix_orders` = primaries with an active plan source plus the holders of active subs;
  `wix_bookings` = booking members; `kisi` = the units of Pass 3's rows; `currentManaged` = the
  union. A family is one unit.
- **Strike clocks move only after the decision (F5).** Proposals carry each clock as the DB
  had it; `evaluateRemovals` runs first; only when its reason is not an anomaly hold are
  observations recorded and clocks cleared. **An anomaly-held sweep neither advances nor clears
  any clock** (`strikeClocksFrozen: true`) — Phase 3b depends on this.
- **Per-member alerts on a mass hold (F9).** `sweep_removal_pending`,
  `revoke_holder_lapse_pending` and `revoke_held_payment_state` are kept when the batch is held
  for `mass_revoke` (a volume problem — each member's evidence still stands) and suppressed only
  for `snapshot_unstable` and `invalid_proposal`, where the evidence itself can't be trusted.

`reconciliation_run`: `status = 'aborted'` only for the anomaly holds (`invalid_proposal`,
`snapshot_unstable`, `mass_revoke`) and the Wix/Kisi read aborts; `observation_only`,
`dry_run`, `auto_revoke_off` are intentional and leave `status = 'success'`. `abort_reason`
carries the hold reason whenever anything was proposed, else NULL. `sanity_gate_triggered`
is true for `snapshot_unstable` / `mass_revoke`, and `sanity_gate_resolved` is then false (a
tripped gate always holds).

Every proposal (removal and repair) and every `held_payment_state` record is written to
`reconciliation_proposal` (`migrations/reconcile-proposal-log.sql`) with `decision = 'held'` and
its `hold_reason` (`payment_state_not_removable` for `held_payment_state`).

`config_alert_log` alert types raised by the sweep — all de-duplicated (no second row while an
unresolved row with the same `alert_type` + `hardware_ref` exists); copy lives in
`core/operator-email-templates.js` `describeConfigAlert` and `admin/public/humanize.js`:

| alert_type | When | `hardware_ref` |
|---|---|---|
| `revoke_invalid_proposal` / `wix_snapshot_anomaly` / `revoke_batch_mass_revoke` | ONE per batch when the decision holds for an anomaly (fallback `revoke_<reason>` for an unmapped anomaly) | `<reason>:<dataSource>:<detail>` |
| `sweep_repair_pending` | Per PAYING member whose door is still missing in Kisi after the Phase 3c door check (it could not give it back, or their Kisi user is gone) | `member:<platformMemberId>` |
| `sweep_door_removal_held` | Phase 3c — doors their plans no longer have are still on in Kisi for more than half the members at once: none were removed | `door_removal:mass` |
| `sweep_removal_pending` | Per member PAYING in neither Wix read whose plan is `ENDED` / `ABSENT` (3B). Suppressed only when the batch is held for `snapshot_unstable` or `invalid_proposal` (kept for `mass_revoke`) | `member:<platformMemberId>` |
| `revoke_holder_lapse_pending` | Per sub-member whose holder's plan is `ENDED` / `ABSENT`. Same suppression rule | `member:<platformMemberId>` |
| `revoke_held_payment_state` | Fix round (F2) — per unit whose Wix payment is `DECLINED` / `PENDING` / `UNKNOWN` (a family is one alert, naming the holder): left alone, never proposed. Same suppression rule | `member:<unitKey>` |
| `kisi_api_unavailable` / `hardware_api_unavailable` | Kisi (or another hardware platform's) assignment read failed — client aborted. Not de-duplicated (plain INSERT, like `wix_api_unavailable`) | `status=<code> code=<code>` |

`finalizeRevoke` (L3) adds `finalize_refused_other_assignments` and
`finalize_refused_shared_user` (see Sub-Member Lifecycle Events above).

**Never written** (removed from `describeConfigAlert` and `humanize.js` in the fix round,
2026-09-10; none was ever committed): `revoke_batch_would_revoke_all`,
`revoke_revalidation_failed`, `revoke_mass_revoke`, `revoke_snapshot_unstable`,
`revoke_auto_revoke_off`, `revoke_auto_revoke_disabled`, `revoke_dry_run`,
`revoke_observation_only`, `revoke_strike_pending`. Every anomaly hold maps to one of the three
types above, and mode / observation-only holds raise no alert. (`revoke_unknown` is kept: it is
`_insertAlertOnce`'s fallback when an alert type is missing.)

**Retired 2026-09-10** (no longer emitted; `humanize.js` keeps their copy for historical
`diagnostic_log` rows): `reconciliation.sanity_gate_triggered`,
`reconciliation.sanity_gate_requery_failed`, `reconciliation.sanity_gate_resolved_proceed`,
`reconciliation.sanity_gate_aborted`. The Wix double read and `revoke-policy` v3's
instability check replace the old requery gate.

### Reconciliation actor format (OB-227, 2026-05-27)

All reconciliation sweep logs and `reconciliation_run.triggered_by_actor_id` rows carry an
actor id of the form `reconciliation-<triggerSource>` where `<triggerSource>` is one of:

| Value | Source |
|---|---|
| `inprocess` | Admin Hub in-process scheduler (`admin/server.js`, 6h interval — OB-196 fallback) |
| `cli` | Local CLI invocation: `node core/reconciliation.js` (developer laptop, ad-hoc) |
| `railway-cron` | Railway Cron service invocation (sniffed via `process.env.RAILWAY_ENVIRONMENT`) |
| `operator-triggered` | Reserved for direct full-sweep invocations from an operator action (rare; per-member operator sync uses `reconcileMember` instead and emits actor `reconcileMember`) |
| `unknown` | Fallback when a caller forgot to pass `triggerSource`. Treat as a bug — every caller must pass a known value. |

Legacy actor `reconciliation-cron` is RETIRED — it masked the trigger source and
was the root cause of OB-227. Greps for the `reconciliation-` prefix continue to
match all of the above.

Per-client `_syncClient` runs inside the sweep inherit the sweep's actor via
`opts.triggeredByActor`, so each `reconciliation_run` row stamps the same
discriminating actor. Operator-triggered `_syncClient` from the manual `/sync/run`
endpoint passes its own `{ type: 'operator', id: <email|id> }` actor and is
unaffected.

---

## Hardware Adapter Events

| Event | Level | Description |
|---|---|---|
| `hw.key.check` | info | Hardware API key validation call |
| `hw.key.invalid` | warn | API key rejected (401) |
| `hw.key.permissions_error` | warn | API key lacks permissions (403) |
| `hw.key.missing` | warn | No API key configured |
| `hw.key.check_failed` | error | Hardware key check returned unexpected error |

---

## Admin Server Events

| Event | Level | Description |
|---|---|---|
| `admin.started` | info | Admin Hub Express server started |
| `admin.member_status_proxy_failed` | warn | Proxy to core engine member-status endpoint failed |
| `admin.unhandled_error` | error | Unhandled Express error caught by global handler |
| `admin.uncaught_exception` | critical | Uncaught exception in admin process |
| `admin.unhandled_rejection` | critical | Unhandled promise rejection in admin process |
| `admin.scheduler.armed` | info | In-process nightly reconcile scheduler armed at admin boot (OB-197). Downgraded from warn 2026-10 (routine lifecycle); the persist override in `EVENT_REGISTRY.json` still lands it in diagnostic_log. |
| `admin.scheduler.reconcile_start` | info | In-process scheduler kicked off the nightly reconcile sweep (OB-197). Downgraded from warn 2026-10; still persisted via the override. |
| `admin.scheduler.reconcile_complete` | info | In-process scheduler nightly reconcile sweep finished cleanly (OB-197). Downgraded from warn 2026-10; still persisted via the override. |
| `admin.scheduler.health_check_armed` | info | In-process 6-hourly hardware key check armed at admin boot (owner hub review 2026-10-15, bug 4: the Railway cron for `core/hardware-health-check.js` never existed). Persisted via override. |
| `admin.scheduler.health_check_start` | info | In-process scheduler kicked off the hardware key check. Persisted via override. |
| `admin.scheduler.health_check_complete` | info | Hardware key check finished cleanly. Persisted via override. |
| `admin.scheduler.health_check_failed` | error | Hardware key check threw. |
| `reconciliation.clients_due` | info | Per-client recurrence gate (bug 7): how many active clients are due for a sync this run; only those are synced and stamped. Persisted via override. |
| `admin.scheduler.owner_daily_armed` | info | Owner daily email scheduler armed at admin boot (sends once a day during OWNER_DAILY_HOUR in OWNER_DAILY_TZ, default 7:00 America/Chicago). Persisted via override. |
| `admin.scheduler.owner_daily_failed` | error | The owner daily tick threw. |
| `email.owner_daily.sent` | info | The owner daily (verdict + one line per problem, counts only) was sent. Persisted: this row is the once-a-day guard. |
| `email.owner_daily.failed` | error | The owner daily could not be sent. |
| `email.owner_daily.no_recipient` | warn | ACCESSSYNC_OWNER_NOTIFICATION_EMAIL is not set, so no owner daily goes out. |
| `email.owner_daily.health_failed` | error | computeOwnerHealth() threw while preparing the owner daily. |
| `email.owner_daily.guard_failed` | warn | The sent-today lookup failed; the daily may be sent twice on a restart. |
| `email.gym_daily.sent` | info | A gym's daily (member-level detail, to the gym's notification email) was sent. Persisted: this row is the once-a-day-per-gym guard. |
| `reconciliation.digest_gym_skipped` | info | The gym's daily was already sent in the last 23h; breadcrumb. |
| `email.owner_digest.sent` | info | The owner's copy of the digest (rows tied to no gym, or a gym with no notification email) was sent. Persisted: this row is its once-a-day guard (added 2026-10-31; before, it went out after every sweep). |
| `reconciliation.digest_owner_skipped` | info | The owner's digest copy was already sent in the last 23h; breadcrumb. |
| `health.owner_copy_failed` | warn | The owner's copy of a Kisi key alert could not be sent (the gym's copy was). |
| `webhook.enqueue_failed` | error | The job queue refused a webhook's job (Redis down). The processed mark is removed so Wix's retry goes through (bug 2). |
| `webhook.unmark_failed` | error | Could not remove the processed mark after a failed enqueue; the event will be treated as a duplicate on retry. |
| `queue.grant.parked.no_door` | warn | A PAYING member's plan resolved to no door because the location lapsed or every door group is gone; dead-lettered as `SUBSCRIPTION_LAPSED` / `HARDWARE_RESOURCE_NOT_FOUND` (bug 3). |
| `plan.no_hardware_group.reason_failed` | warn | The resolver could not classify why a mapped plan has no door; treated as "no group chosen yet". |
| `admin.scheduler.reconcile_failed` | error | In-process scheduler nightly reconcile sweep threw (OB-197). Persist override is redundant-but-explicit. |
| `admin.wix_instance_wired` | info | **PERSISTED via EVENT_REGISTRY.json override (2026-05-27).** Wix App signed-instance verified and `clients.platform_instance_id` wired to the operator's client row. |
| `admin.retry.unroutable_event_type` | warn | Phase 1 (2026-09-10, I-9) — a manual retry of an `error_queue` row was refused because its event type is neither a grant nor a revoke (`core/event-routing.js` `jobNameForEventType` → null). Nothing enqueued, the row is NOT marked resolved; single retry answers 422 `{ error, reason }`, bulk retry skips the row and counts it in `skipped`. Emitted by `admin/routes/errors.js` (single + bulk), `admin/routes/members.js` and the operator "Retry now" in `admin/routes/operator.js`. Context: `{ clientId, errorId, eventType, route, reason }` — `route` ∈ `admin.errors.retry`, `admin.errors.bulk_retry`, `admin.members.retry`, `operator.errors.retry`. |
| `admin.retry.unreadable_payload` | warn | Phase 1 (I-9) — same refusal because the stored payload is unreadable: bad JSON, null, an array, or not an object. Nothing enqueued, row NOT resolved. Same routes and context as `admin.retry.unroutable_event_type`. Only reached for grants: a removal is refused first (`admin.retry.revoke_disabled`), whatever its payload. |
| `admin.retry.revoke_disabled` | warn | Phase 1 fix round (2026-09-10, F1 — overrides I-9) — a manual retry of an `error_queue` row whose event type routes to a **revoke** (`jobNameForEventType` → `'revoke'`) was refused. Replaying a stale removal hours or days later can take door access from someone who has since paid, and Phase 1 enables no new removal path. Checked before the payload is read. Nothing enqueued, no UPDATE, the row stays open; single retry answers 422 `{ error, reason: 'revoke_retry_disabled' }` (members.js also returns `errorId`), bulk retry skips the row with a per-row reason. The `error` text is the gym-owner sentence "Retrying a door-access removal is paused while AccessSync's safety checks are rolled out. Nothing was changed — if this person should lose access, remove them in Kisi." Grants still replay as `{ tenantId, standardEvent }`. Same routes and context as `admin.retry.unroutable_event_type`. |
| `admin.retry.wont_help` | warn | A manual retry of an `error_queue` row whose guidance (`core/error-guidance.js`) says Retry cannot help — it would send the same request and fail the same way — was refused. Nothing enqueued, no UPDATE, the row stays open (it used to be re-queued and marked resolved, so it left the panel while the member was still without access). Single retry answers 422 `{ error, reason: 'retry_wont_help' }`; bulk retry skips the row with a per-row reason. Same routes and context as `admin.retry.revoke_disabled`. |

### Admin client/location mutation events (PERSISTED via EVENT_REGISTRY.json override, 2026-05-27)

These admin-panel (owner) mutations were previously suppressed-by-default after OB-176 dropped info-level events. Restored to persist so Builder can see lifecycle changes in the trace timeline.

| Event | Level | Description |
|---|---|---|
| `admin.client_created` | info | Owner created a new client account from Admin Panel |
| `admin.client_archived` | info | Owner archived a client (soft-delete via `archived_at`) |
| `admin.client_restored` | info | Owner restored a previously archived client |
| `admin.client_deleted` | info | Owner hard-deleted a client record |
| `admin.api_key_set` | info | Owner saved a client-level hardware API key (org default) |
| `admin.location_created` | info | Owner created a new location for a client |
| `admin.location_reactivated` | info | Owner reactivated a previously suspended location |
| `admin.location_activated` | info | Owner activated a location (lifecycle gate) |
| `admin.location_api_key_set` | info | Owner saved a per-location hardware API key override |
| `admin.activate_location_done` | info | Activate-location workflow completed successfully |
| `admin.lapse_trigger` | info | Owner triggered location-lapse suspend/activate path |

### Admin sub-member mutation events (PERSISTED via EVENT_REGISTRY.json override, 2026-05-27)

Member Hub family-plan workflow events (DR-040 + DR-044). Restored to persist so sub-member draft/submit/revoke history shows in the trace timeline.

| Event | Level | Description |
|---|---|---|
| `admin.sub_member_added` | info | Sub-member draft row inserted under a holder |
| `admin.sub_member_updated` | info | Sub-member draft fields updated |
| `admin.sub_member_deleted` | info | Sub-member draft hard-deleted (status='draft' path per DR-044) |
| `admin.sub_member_revoke_queued` | info | Submitted/active sub-member revoke job enqueued (entering 'removing' state per DR-044) |
| `admin.sub_member_removed` | info | Sub-member removal pathway summary line |
| `admin.sub_member_grant_queued` | info | Submitted sub-member draft promoted — grant job enqueued |
| `admin.sub_members_submitted` | info | Holder submitted N sub-member drafts (batch) |
| `admin.holder_claim_slot_queued` | info | Holder claimed an open sub-member slot for themselves — grant enqueued |
| `admin.holder_release_slot_queued` | info | Holder released their claimed slot — revoke enqueued |

---

## Operator Routes Events (PERSISTED via EVENT_REGISTRY.json override, 2026-05-27)

Operator-portal (per-client operator scope) mutation events. All persisted-by-override so the operator sees plan-mapping/save/sync activity in the trace timeline.

| Event | Level | Description |
|---|---|---|
| `operator.sync.granted` | info | Per-mapping reconcile granted a hardware role for a member (mapping_activated or group_added context) |
| `operator.sync.revoked` | info | Per-mapping reconcile revoked a hardware role for a member (mapping_deactivated or group_removed context) |
| `operator.sync.revoke_skipped` | info | Revoke skipped because other-mapping grants still hold access for the same group |
| `operator.sync.revoke_failed` | error | `revokeMappingSource` (door taken off a plan, or plan switched off) threw. `kisiDone:false` — Kisi `removeRole` (or the C-4 check before it) failed: the source row stays and a `config_alert_log` `door_removal_failed` row is raised, one unresolved per `hardware_ref` `member_id=<access id> group_id=<hardware group id>` (per member and door), `plan_mapping_id` set; copy in `describeConfigAlert` and `admin/public/humanize.js`. `kisiDone:true` — the door is gone, only the row delete failed. Context: `{ clientId, mappingId, memberId, hardwareGroupId, reason, kisiDone }` |
| `operator.sync.grant_failed` | error | `grantMappingGroup` (door added to a plan, plan switched on, remap) failed. `kisiDone:false` — Kisi `assignRole` failed: the gym gets `door_grant_failed`, or `door_swap_held` when the same save was also taking a door away and the member would have been left with no door from the plan (that door is kept; see `operator.sync.revoke_held`). Same `hardware_ref` shape as `door_removal_failed`. `kisiDone:true` — the door is on in Kisi, only the row write failed. Context: `{ clientId, mappingId, memberId, hardwareGroupId, reason, kisiDone }` |
| `operator.sync.revoke_held` | warn | A door being taken off was left on for one member because their new door failed (`door_swap_held`) — taking it would have left them with no door from the plan |
| `operator.sync.restore_queued` | info | **PERSISTED via EVENT_REGISTRY.json override.** A plan came back (switched on, or its first door after having none): one synthetic `plan.purchased` grant (`syntheticSource 'operator.plan_mapping.restore'`) queued per member paying for it (`member_billing` active, seat not released). Context: `{ clientId, mappingId, queued }` |
| `operator.sync.door_alert_resolve_failed` | warn | `resolveDoorAlerts` (core/plan-door-sync.js) could not mark a member-and-door alert resolved after the reconcile sweep gave the door (`door_grant_failed` / `door_swap_held`) or took it off (`door_removal_failed`). Best-effort; the alert stays open. Context: `{ clientId, memberId, hardwareGroupId }` |
| `operator.sync.door_alert_failed` | error | A `door_removal_failed` / `door_grant_failed` / `door_swap_held` alert INSERT itself failed (best-effort) |
| `operator.sync.manual_run` | info | Operator triggered an ad-hoc per-client sync run |
| `operator.location.reactivated` | info | Operator reactivated a location and mapping fan-out completed |
| `operator.location.apikey_set` | info | Operator saved a per-location hardware API key from the operator portal |
| `operator.retry.pending_hardware` | info | Operator triggered retry of pending_hardware members for a client |
| `operator.setup.bypass_accepted` | info | Operator bypass during onboarding accepted (owner PIN flow) |
| `admin.client.invite_issued` | info | Owner issued a setup link for one client (core/invite-token.js). The link itself is never logged; the audit row is `client.invite_issued` in activity_event |
| `operator.setup.client_upserted` | info | Onboarding saved the session client's profile (the owner creates the client; the wizard updates it) |
| `operator.setup.location_created` | info | Onboarding step created the operator's first location |
| `operator.setup.apikey_set` | info | Onboarding step set the operator's hardware API key |
| `operator.setup.location_activated` | info | Onboarding step activated the location (optional `created_bs` flag when a billing_subscriptions row was created in the same call) |
| `operator.apikey.rotated` | info | Operator rotated the client-level hardware API key |
| `operator.notification.updated` | info | Operator updated `notification_email` |
| `operator.member.unlock` | info | Operator unlocked a stuck `in_flight` member back to `recovery_pending` (OB-202 path) |
| `operator.member_sync.run` | info | Operator triggered per-member reconcile |
| `operator.member.welcome_email_resent` | info | Operator manually resent the access_ready email to one member (Members page kebab menu) |
| `operator.member.resend_welcome_email_failed` | error | Manual welcome-email resend threw (DB error, template error) — distinct from a Resend delivery failure, which `sendMemberEmail` already logs as `email.member.failed` |

## Location Lapse / Reactivation Events (core/location-lapse.js)

A lapse (`suspendLocationMembers`) suspends each member's Kisi user and flips their source rows at that
location to `failed` with `failure_reason = 'location_lapse'`. Reactivation (`reactivateLocationMembers`,
called by both activate endpoints — operator portal and owner hub) turns exactly those members back on via
`hardwareAdapter.enableAccess` (the payment.recovered call) and restores the marked rows.

| Event | Level | Description |
|---|---|---|
| `location.already_cancelled` | info | Lapse skipped: the location is already cancelled |
| `location.no_active_members` | info | Lapse found no members with active access at the location |
| `location.no_hardware_user` | warn | Lapse or reactivation: the member has no Kisi user (day-pass only) — source rows flipped/restored, no Kisi call |
| `location.suspend_member_failed` | error | Lapse: one member's Kisi suspend or source-row flip threw; the others proceed |
| `location.lapse_complete` | info | Lapse finished: `{ location, suspended, skipped, errors }` |
| `location.reactivate_complete` | info | **PERSISTED via EVENT_REGISTRY.json override.** Reactivation finished: `{ clientId, locationId, location, restored, skipped, held, errors }`. `restored` = members turned back on; `held` = left off because a Wix payment failed after the lapse (payment.recovered restores them); `errors` = members still locked out (each alerted) |
| `location.reactivate_nothing_to_restore` | info | Reactivation found no lapse-marked members (e.g. a new location's auto-activate) and returned before any connector lookup — no alert. Breadcrumb, `persist: false` |
| `location.reactivate_member_held` | warn | A lapse-paused member was left off: `disabled` (payment.failed) was logged after their lapse. Context: `{ memberId, reason }` |
| `location.reactivate_member_busy` | warn | A lapse-paused member was left off because their access row is `in_flight` / `pending_identity` / `recovery_pending` — alerted as `location_reactivate_skipped` (never touched) |
| `location.reactivate_member_failed` | error | Kisi `enableAccess` or the source-row restore threw for one member; rows stay marked so a later activate retries; alerted as `location_reactivate_failed` |
| `location.reactivate_failed` | error | Reactivation could not start (location / connector / API key missing); alerted as `location_reactivate_failed` with `location_id=… reason=no_hardware_context` |
| `location.reactivate_alert_failed` | warn | Writing or resolving a `location_reactivate_*` alert itself failed (best-effort) |

`config_alert_log` alert type `location_reactivate_failed` — one unresolved row per `hardware_ref`
(`member_id=<access id> kisi_user_id=<id> location_id=<id>`, or `location_id=<id> reason=…` for a run that could
not start). `location_reactivate_skipped` — same ref, for a member left alone because another change was in
progress. Both are resolved (`resolved_at`) when a later run turns that member back on (or, for the run-level
ref, when a run can start). Copy: `core/operator-email-templates.js` `describeConfigAlert` and `admin/public/humanize.js`.

---

## Activity Events (admin mutation actions)

| Event | Level | Description |
|---|---|---|
| `plan_mapping.created` | activity | Operator created a new plan mapping |
| `plan_mapping.updated` | activity | Operator updated a plan mapping |
| `plan_mapping.deleted` | activity | Operator deleted a plan mapping |
| `api_key.saved` | activity | Operator saved a hardware API key |
| `api_key.rotated` | activity | Operator rotated/replaced a hardware API key |
| `location.created` | activity | Operator created a new location |
| `location.suspended` | activity | Operator suspended a location |
| `location.activated` | activity | Operator reactivated a location |
| `member.synced` | activity | Operator triggered per-member reconcile |
| `error.retried` | activity | Operator manually retried a dead-lettered job |
| `client.updated` | activity | Client settings updated |

---

## Logger Internal Events

| Event | Level | Description |
|---|---|---|
| `logger.diagnostic_log_write_failed` | error | diagnostic_log INSERT failed — written to stdout only |
| `activity.write_failed` | error | activity_event INSERT failed — written to stdout only |

---

## Member Email Events (DR-052, 2026-07-05)

Member-facing branded email pipeline (`core/member-mailer.js` + queue-worker hooks).
Send outcomes are auditable in `member_email_log`; these events cover the decision trail.

| Event | Level | Description |
|---|---|---|
| `email.member.sent` | info | Branded member email handed to Resend (resendId recorded on member_email_log) |
| `email.member.suppressed` | info | Send skipped — dedup hit or synthetic source not on the allow-list |
| `email.member.skipped_disabled` | info | Send skipped — client's member_emails_enabled toggle is off, or no recipient address |
| `email.member.failed` | warn | Send attempt failed (Resend error / exception) — grant/revoke job unaffected |

## Operator Alert Email Events (2026-07-25)

AccessSync-branded operator alerts (`core/operator-mailer.js`). All six alert types —
hardware key, orphaned groups, archived plans, blocked traffic, member failure, and the
nightly digest — route through this one send path.

| Event | Level | Description |
|---|---|---|
| `email.operator.sent` | info | Operator alert handed to Resend |
| `email.operator.failed` | error | Send attempt failed (Resend error / exception) — never fails the caller |
| `email.operator.no_recipient` | warn | No notification email resolved for this client or owner fallback |
| `health.alert_suppressed` | info | Repeat hardware-key alert withheld by the escalate-then-cool-down rule (every run for the first 24h of a failure, then once per day) |

## Email Branding Activity Events (DR-052)

| Event | Level | Description |
|---|---|---|
| `email_branding.updated` | activity | Operator saved member-email branding (colors / enabled toggle) |
| `email_branding.logo_uploaded` | activity | Operator uploaded a member-email logo |
| `email_branding.test_sent` | activity | Operator sent a branded test email to the admin contact |

## Day Pass Events (OB-98 / OB-101 / OB-251, 2026-09-14)

A day pass is a Wix 1-day pricing plan delivered as a Kisi **group link** (QR code +
access link, `POST /group_links`) instead of a hardware user + role assignment. The
link id lives in `member_access_sources.role_assignment_id` with `source_type='day_pass'`;
`valid_until` is the expiry. `core/day-pass-sweep.js` revokes on time.

| Event | Level | Description |
|---|---|---|
| `kisi.group_link.creating` | info | POST /group_links about to fire (group, tenant, window) |
| `kisi.group_link.created` | info | Group link created — id + whether the response carried a link URL / QR image (keys only, never values) |
| `kisi.group_link.create_failed` | error | POST /group_links failed |
| `kisi.group_link.deleted` | info | Group link deleted after the DR-045 Layer B marker check passed |
| `kisi.group_link.delete_skipped_already_gone` | info | GET or DELETE returned 404 — idempotent success |
| `kisi.group_link.delete_refused_unowned` | warn | Link carries no AccessSync marker — refused (operator's own link) |
| `kisi.group_link.delete_refused_cross_tenant` | warn | Link's marker names a different tenant — refused |
| `kisi.group_link.delete_guard_fetch_failed` / `kisi.group_link.delete_failed` | error | Guard read or DELETE failed (non-404) |
| `kisi.list_group_links_no_key` | warn | listGroupLinks called with no API key |
| `grant.day_pass.link_creating` | info | Day-pass grant about to create a link for one mapping |
| `grant.day_pass.link_created` | info | Link created and recorded on the assignment (member_access_log `provisioned`, credential_type `qr`) |
| `grant.day_pass.link_failed` | warn | Link creation failed for one mapping — partial-failure rule applies |
| `grant.day_pass.synthetic_skipped` | info | Synthetic re-grant (reconcile) carried no endDate — deliberate no-op |
| `grant.day_pass.claim_lost` | info | Another job already claimed this (member × plan × group) — Wix triple-fire absorbed |
| `queue.grant.day_pass.complete` | info | Day-pass grant recorded; QR email dispatched |
| `revoke.day_pass.link_deleted` | info | Revoke deleted the Kisi link then the source row (link first — 404-idempotent) |
| `revoke.payment_failed.no_hardware_user` | warn | payment.failed for a day-pass-only member — status flip only, no suspend call |
| `queue.grant.recovered.no_hardware_user` | warn | payment.recovered for a day-pass-only member — no enableAccess call |
| `reconciliation.day_pass_plan_skipped` | warn | Pass 1 skipped a day-pass plan — reconcile never backfills a time-boxed link |
| `day_pass_sweep.start` / `day_pass_sweep.complete` | info | 15-minute sweep lifecycle (expired count, orphan count). Both suppressed (`.complete` since 2026-10-19); `admin.scheduler.day_pass_sweep_complete` is the persisted heartbeat. |
| `day_pass_sweep.revoke_queued` | info | Expired pass → synthetic `plan.cancelled` revoke job (`day-pass-sweep.expired`) |
| `day_pass_sweep.enqueue_failed` | error | Could not enqueue the revoke job |
| `day_pass_sweep.orphan_link_deleted` | info | Expired, marker-owned link with no DB row deleted |
| `day_pass_sweep.orphan_delete_failed` / `day_pass_sweep.list_links_failed` / `day_pass_sweep.key_decrypt_failed` | warn | Orphan pass skipped a client or a link |
| `day_pass_sweep.fatal` | critical | Sweep process crashed (Railway Cron entry point) |
| `admin.scheduler.day_pass_sweep_armed` / `_start` / `_complete` / `_failed` | warn / error | In-process 15-minute scheduler lifecycle (admin/server.js) |
| `member.day_pass.lookup` | info | Thank-you page asked for a member's day pass (found / not, source status) — `core/day-pass-api.js` |
| `member.day_pass.ready` | info | Pass returned to the thank-you page (whether a QR image and a link URL were available — never the values) |
| `member.day_pass.qr_served` | info | QR image streamed from a valid short-lived signed URL |
| `member.day_pass.rejected` | warn | POST /member/day-pass failed HMAC verification |
| `member.day_pass.link_fetch_failed` | warn | Kisi GET /group_links/:id failed — response degrades to link-only |
| `member.day_pass.error` / `member.day_pass.qr_error` | error | Unhandled failure in the lookup / image handler |
| `kisi.group_link.fetch_failed` | error | GET /group_links/:id failed (non-404) |
| `queue.grant.store.no_mapped_item` | info | A paid Wix Stores order contained nothing mapped to a door (merchandise-only basket) — skipped, no alert |
| `queue.grant.store.multiple_mapped_items` | warn | More than one mapped item in one store order — the first grants, the rest are ignored |
| `wix.parse.store_order_no_items` | warn | A `wixStores.orderPaid` payload carried no line items |
| `wix.store_products.fetched` | info | Wix Stores product list pulled for the Plan Mapping picker |
| `wix.store_products.fetch_failed` | error | Stores product list unavailable — Plan Mapping still renders plans and services |
| `operator.plan_mapping.day_pass_unsupported` | warn | Day-pass save refused — the client's connector cannot mint a guest QR credential |
| `queue.grant.store.multiple_mapped_items` | info | A store basket held more than one mapped pass — each is granted |
| `queue.grant.store.non_day_pass_item_skipped` | info | A store line item mapped to something other than a day pass was skipped. Normal for every Pricing Plan purchase: Wix also fires `store.order_paid` for the plan's eCom checkout, and plans are granted by their own `plan.*` webhooks (fix 2026-10-05, 59 members double-granted before it) |
| `grant.day_pass.units_capped` | warn | An order's quantity exceeded the 50-code sanity ceiling |
| `operator.email_branding.guide_uploaded` | info | Operator uploaded the QR entry guide PDF (attached to every QR-code email) |
| `operator.email_branding.guide_removed` | info | Operator removed the QR entry guide PDF |
| `operator.email_branding.guide_upload_failed` | error | Storage rejected the QR entry guide upload |

## Login Email Swap Events (DR-056, 2026-11-05)

A changed Wix login email swaps the member's Kisi user (`core/login-email-swap.js`, queue job `email_swap`). No event ever carries an email address (DR-001).

| Event | Level | Description |
|---|---|---|
| `login_email_swap.skipped` | info | A member-profile update that needs no swap: gym switch off, email unchanged, unknown member, no API key. Fires on every ordinary profile edit, so it is not persisted |
| `login_email_swap.email_stored` | info | The member had no Kisi user (or Kisi already showed the new email), so only the stored email was updated |
| `login_email_swap.user_created` | info | The replacement Kisi user was created (old and new Kisi ids recorded) |
| `login_email_swap.complete` | info | Swap finished: access moved, records updated, old Kisi user deleted |
| `login_email_swap.deferred` | info | Swap postponed (live day pass, an in-flight job, or Wix not yet reporting the new email as verified: waits 5 minutes, once); the job returns later without using a retry |
| `login_email_swap.unverified_cleared` | info | A verified login-email update went through, so the member's earlier `LOGIN_EMAIL_UNVERIFIED` error rows were marked resolved (Wix reports a new email as unverified for a few seconds) |
| `login_email_swap.rolled_back` | warn | A step failed after the new Kisi user was created; the new user was deleted and our records were left untouched |
| `login_email_swap.rollback_failed` | error | Rolling back could not delete the new Kisi user; a stray user exists and the old one still works |
| `login_email_swap.old_user_delete_failed` | error | The member is fully moved but the old Kisi user could not be deleted; flagged on the Errors page and no emails are sent |
| `login_email_swap.no_admin_contact` | warn | The gym has no admin contact, so the old-address notice has no "That wasn't me" button |
| `queue.email_swap.done` | info | An `email_swap` job finished (outcome recorded); a breadcrumb, not persisted |
