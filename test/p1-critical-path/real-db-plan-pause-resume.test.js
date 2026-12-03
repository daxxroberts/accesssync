/**
 * ┌─────────────────────────────────────────────────────────────────────────┐
 * │  PRIORITY 1 — CRITICAL PATH (real database)                             │
 * │  Scenario: a member's Wix plan is paused, then resumed.                 │
 * │                                                                         │
 * │  Paused  → the door locks for the buyer AND everyone on their Couples / │
 * │            Family plan. Nobody is deleted in Kisi, no record is wiped.  │
 * │  Resumed → everyone gets the door back.                                 │
 * │  Ended   → removed as usual.                                            │
 * │                                                                         │
 * │  This is the lock the future Stripe connector uses for a past-due       │
 * │  member, and it also covers the gym pausing a plan by hand in Wix.      │
 * │  Before 2026-12-03 a pause suspended only the buyer (never the seats),  │
 * │  turned off every plan of theirs (not just the paused one), and a       │
 * │  missed resume had no backstop.                                         │
 * │                                                                         │
 * │  Drives the real queue worker and the real sweep against a real         │
 * │  Postgres engine (PGlite, production schema snapshot). Only Kisi,       │
 * │  Redis, Wix reads, email and auth are faked.                            │
 * └─────────────────────────────────────────────────────────────────────────┘
 */

'use strict';

jest.mock('../../db',                         () => require('../helpers/real-db/pglite-db'));
jest.mock('../../adapters/hardware-adapter',  () => require('../helpers/real-db/fake-kisi').adapter);
jest.mock('../../core/redis-utils',           () => ({ getRedisConnection: jest.fn(() => ({})) }));
jest.mock('../../core/webhook-processor',     () => ({ eventQueue: { add: jest.fn(), getJob: jest.fn() } }));
jest.mock('../../core/crypto-utils',          () => ({ decryptApiKey: jest.fn(k => k), encryptApiKey: jest.fn(k => k) }));
jest.mock('../../core/retry-engine',          () => ({ handleFailure: jest.fn() }));
jest.mock('../../core/operator-mailer',       () => ({ sendOperatorEmail: jest.fn(async () => ({ sent: false, reason: 'test' })) }));
jest.mock('../../adapters/wix/wix-plans-api', () => ({
  listOrdersClassified:  jest.fn(),
  listConfirmedBookings: jest.fn(),
  listActiveOrders:      jest.fn(),
}));
jest.mock('../../core/member-mailer',         () => ({
  maybeSendGrantEmail:            jest.fn(async () => {}),
  captureAccessRemovedContext:    jest.fn(async () => null),
  maybeSendAccessRemovedEmail:    jest.fn(async () => {}),
  maybeSendAccessSuspendedEmail:  jest.fn(async () => {}),
  maybeSendAccessRestoredEmail:   jest.fn(async () => {}),
}));
jest.mock('bullmq', () => ({
  Worker: jest.fn().mockImplementation(() => ({ on: jest.fn() })),
  UnrecoverableError: class UnrecoverableError extends Error {},
  DelayedError: class DelayedError extends Error {},
  Queue: jest.fn(),
}));
jest.mock('../../admin/middleware/activity',  () => ({ recordActivity: jest.fn() }));
jest.mock('../../admin/middleware/auth', () => ({
  requireAuth:                (_req, _res, next) => next(),
  requireAuthPage:            (_req, _res, next) => next(),
  requireAuthPageOrOperator:  (_req, _res, next) => next(),
  requireAuthOrOperator:      (_req, _res, next) => next(),
  requireInviteToken:         (_req, _res, next) => next(),
  signToken:                  jest.fn(() => 'mock-token'),
  signOperatorToken:          jest.fn(() => 'mock-op-token'),
}));

const express          = require('express');
const request          = require('supertest');
const realDb           = require('../helpers/real-db/pglite-db');
const kisi             = require('../helpers/real-db/fake-kisi');
const wix              = require('../../adapters/wix/wix-plans-api');
const memberMailer     = require('../../core/member-mailer');
const standardAdapter  = require('../../adapters/standard-adapter');
const { eventQueue }   = require('../../core/webhook-processor');
const { processJob }   = require('../../core/queue-worker');
const { mintTraceId }  = require('../../core/trace-context');
const reconciliation   = require('../../core/reconciliation');

const COUPLES  = 'plan-couples';
const STUDENT  = 'plan-student';
const FRONT    = 'grp-front-door';      // HOG maps every plan to one door group

let app;
let tenantId;
let locationId;
let logLines = [];
let originalWrite;

beforeAll(() => {
  originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    if (typeof chunk === 'string' && chunk.trim().startsWith('{')) {
      try { logLines.push(JSON.parse(chunk.trim())); } catch (_) { /* not a log line */ }
    }
    return true;
  };
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.admin = { role: 'admin', userId: 'owner' }; next(); });
  app.use('/operator', require('../../admin/routes/operator'));
});

afterAll(async () => {
  process.stdout.write = originalWrite;
  await realDb.close();
});

beforeAll(() => realDb.reset(), 60000);

beforeEach(async () => {
  logLines = [];
  kisi.reset();
  eventQueue.add.mockClear();
  reconciliation._doubleReadDelayMs = 0;
  reconciliation._sweepTraceId = 'pause-resume-test';
  delete process.env.HOLDER_PAUSE_CASCADE;
  delete process.env.RECONCILE_RESUME_REPAIR;
  await realDb.reset();
  tenantId = (await realDb.query(
    `INSERT INTO clients (name, source_site_id, source_api_key, auto_revoke_mode)
     VALUES ('House of Gains', 'wix-site', 'wix-key', 'off') RETURNING id`)).rows[0].id;
  locationId = (await realDb.query(
    `INSERT INTO locations (client_id, name) VALUES ($1, 'Roland') RETURNING id`, [tenantId])).rows[0].id;
  await realDb.query(`INSERT INTO billing_subscriptions (client_id, location_id, status) VALUES ($1, $2, 'active')`, [tenantId, locationId]);
  await realDb.query(
    `INSERT INTO connector_subscriptions (client_id, hardware_platform, hardware_api_key, status)
     VALUES ($1, 'kisi', 'test-kisi-key', 'active')`, [tenantId]);
  await addPlan(COUPLES, 'Couples');
  await addPlan(STUDENT, 'Student');
});

// ── fixtures ────────────────────────────────────────────────────────────────

const mappingIds = {};
async function addPlan(planId, name) {
  const pm = await realDb.query(
    `INSERT INTO plan_mappings (client_id, source_plan_id, hardware_group_id, plan_name, door_name, status, access_type, location_id)
     VALUES ($1, $2, $3, $4, 'Front door', 'active', 'group', $5) RETURNING id`,
    [tenantId, planId, FRONT, name, locationId]);
  await realDb.query(
    `INSERT INTO plan_mapping_groups (mapping_id, hardware_group_id, door_name) VALUES ($1, $2, 'Front door')`,
    [pm.rows[0].id, FRONT]);
  mappingIds[planId] = pm.rows[0].id;
}

let seq = 0;
function job(name, platformMemberId, event) {
  seq += 1;
  return {
    id: `job-${seq}`, name, attemptsMade: 0, opts: { attempts: 5 },
    data: { tenantId, standardEvent: {
      traceId: mintTraceId(), eventId: `evt-${seq}`, sourcePlatform: 'wix', platformMemberId, ...event,
    } },
  };
}

/** What Wix sends through the site script, already normalised by wix-adapter. */
const purchase = (who, planId = COUPLES) => job('grant',  who, {
  eventType: 'plan.purchased', planId, wixOrderId: `order-${who}-${planId}`,
  email: `${who}@example.com`, name: `${who} Example`,
});
const pause    = (who, planId = COUPLES) => job('revoke', who, { eventType: 'payment.failed',    planId, rawEventType: 'wixPricingPlans.orderPaused' });
const resume   = (who, planId = COUPLES) => job('grant',  who, { eventType: 'payment.recovered', planId, rawEventType: 'wixPricingPlans.orderResumed' });
const ended    = (who, planId = COUPLES) => job('revoke', who, {
  eventType: 'plan.cancelled', planId, wixOrderId: `order-${who}-${planId}`, rawEventType: 'wixPricingPlans.orderEnded',
});

/** Runs the job, then every job it queued (the seats), the way BullMQ would. */
async function run(j) {
  const before = eventQueue.add.mock.calls.length;
  await processJob(j);
  const queued = eventQueue.add.mock.calls.slice(before);
  for (const [name, data, opts] of queued) {
    await processJob({ id: opts.jobId, name, attemptsMade: 0, opts: { attempts: 5 }, data });
  }
}

async function access(who) {
  return (await realDb.query(
    `SELECT ma.id, ma.status, ma.hardware_user_id, mm.email
       FROM member_access ma JOIN member_master mm ON mm.id = ma.member_master_id
      WHERE mm.client_id = $1 AND mm.platform_member_id = $2`, [tenantId, who])).rows[0];
}
async function sources(who) {
  const a = await access(who);
  return (await realDb.query(
    `SELECT source_plan_id, status, failure_reason FROM member_access_sources
      WHERE access_id = $1 ORDER BY source_plan_id`, [a.id])).rows;
}
const canOpen    = async (who) => kisi.canOpen((await access(who)).hardware_user_id, FRONT);
const kisiExists = async (who) => kisi.state.users.has(String((await access(who)).hardware_user_id));
const logged     = (event) => logLines.filter(l => (l.event || l.message) === event);

/** A Couples holder plus their partner, seated the way the Member Hub's submit does it. */
async function couple(holder = 'hana', partner = 'pat') {
  await run(purchase(holder));
  const holderMm = (await realDb.query(
    `SELECT id FROM member_master WHERE client_id = $1 AND platform_member_id = $2`, [tenantId, holder])).rows[0].id;
  const seatId = `${holder}###as${partner}`;
  await standardAdapter.createSubMemberDraft({
    clientId: tenantId, sourcePlatform: 'wix', hardwarePlatform: 'kisi', holderMasterId: holderMm,
    subPlatformMemberId: seatId, firstName: partner, lastName: 'Example', email: `${partner}@example.com`, phone: null,
    planMappingId: mappingIds[COUPLES], sourcePlanId: COUPLES, hardwareGroupId: FRONT,
  });
  await run(job('grant', seatId, {
    eventType: 'plan.purchased', planId: COUPLES, email: `${partner}@example.com`, name: `${partner} Example`,
    synthetic: true, syntheticSource: 'multi-member.submit',
  }));
  expect(await canOpen(holder)).toBe(true);
  expect(await canOpen(seatId)).toBe(true);
  return { holder, seat: seatId };
}

/** One Sync now, as the dashboard runs it, with Wix reporting these orders. */
async function sweep(orders) {
  wix.listOrdersClassified.mockResolvedValue(orders);
  wix.listConfirmedBookings.mockResolvedValue([]);
  const res = await request(app).post('/operator/sync/run').send({ clientId: tenantId });
  expect(res.status).toBe(200);
  return res.body;
}
const order = (who, planId, classification) => ({
  orderId: `order-${who}-${planId}`, memberId: who, planId, classification,
  status: classification === 'DECLINED' ? 'PAUSED' : 'ACTIVE', lastPaymentStatus: 'PAID',
  autoRenewCanceled: false, endDate: null, rawOrder: null,
});

// ── One member ──────────────────────────────────────────────────────────────

describe('[P1] real DB — a paused plan locks the door, a resumed plan opens it', () => {
  test('pause: door locked, Kisi user and records kept; resume: door open again', async () => {
    await run(purchase('dana'));
    const userId = (await access('dana')).hardware_user_id;

    await run(pause('dana'));
    expect(await canOpen('dana')).toBe(false);
    expect(await kisiExists('dana')).toBe(true);                 // nobody deleted
    expect([...kisi.state.roles.values()].some(r => r.userId === String(userId))).toBe(true); // door group kept
    expect(await access('dana')).toMatchObject({ status: 'inactive', email: 'dana@example.com' }); // PII kept
    expect(await sources('dana')).toEqual([{ source_plan_id: COUPLES, status: 'failed', failure_reason: 'plan_paused' }]);
    expect(memberMailer.maybeSendAccessSuspendedEmail).toHaveBeenCalledTimes(1);

    await run(resume('dana'));
    expect(await canOpen('dana')).toBe(true);
    expect((await access('dana')).hardware_user_id).toBe(userId); // same Kisi user, no re-invite
    expect(await access('dana')).toMatchObject({ status: 'active' });
    expect(await sources('dana')).toEqual([{ source_plan_id: COUPLES, status: 'active', failure_reason: null }]);
    expect(memberMailer.maybeSendAccessRestoredEmail).toHaveBeenCalledTimes(1);
  });

  test('a repeated resume changes nothing and sends no second email', async () => {
    await run(purchase('dana'));
    await run(pause('dana'));
    await run(resume('dana'));
    kisi.adapter.enableAccess.mockClear();
    memberMailer.maybeSendAccessRestoredEmail.mockClear();

    await run(resume('dana'));
    expect(await canOpen('dana')).toBe(true);
    expect(await sources('dana')).toEqual([{ source_plan_id: COUPLES, status: 'active', failure_reason: null }]);
    expect(kisi.adapter.enableAccess).not.toHaveBeenCalled();
    expect(memberMailer.maybeSendAccessRestoredEmail).not.toHaveBeenCalled();
    expect(logged('queue.grant.recovered.nothing_to_restore')).toHaveLength(1);
  });

  test('a plan that ends while paused is removed as usual (Kisi user deleted)', async () => {
    await run(purchase('dana'));
    await run(pause('dana'));
    const userId = (await access('dana')).hardware_user_id;

    await run(ended('dana'));
    expect(kisi.state.users.has(String(userId))).toBe(false);
    expect((await access('dana')).status).toBe('deleted');
  });
});

// ── The whole Couples plan ──────────────────────────────────────────────────

describe('[P1] real DB — a pause locks everyone on the plan, a resume lets everyone back', () => {
  test('Couples: holder paused → partner locked too, nobody deleted; resumed → both open', async () => {
    const { holder, seat } = await couple();

    await run(pause(holder));
    expect(await canOpen(holder)).toBe(false);
    expect(await canOpen(seat)).toBe(false);
    expect(await kisiExists(seat)).toBe(true);
    expect(await access(seat)).toMatchObject({ status: 'inactive', email: 'pat@example.com' }); // not removing / deleted
    expect(await sources(seat)).toEqual([{ source_plan_id: COUPLES, status: 'failed', failure_reason: 'plan_paused' }]);
    // The partner hears nothing from AccessSync: Wix and the gym talk to the buyer.
    expect(memberMailer.maybeSendAccessSuspendedEmail).toHaveBeenCalledTimes(2);
    const seatCall = memberMailer.maybeSendAccessSuspendedEmail.mock.calls.find(c => c[0].standardEvent.platformMemberId === seat);
    expect(seatCall[0].standardEvent.synthetic).toBe(true);

    await run(resume(holder));
    expect(await canOpen(holder)).toBe(true);
    expect(await canOpen(seat)).toBe(true);
    expect(await sources(seat)).toEqual([{ source_plan_id: COUPLES, status: 'active', failure_reason: null }]);
  });

  test('Couples plan ends while paused → the partner is removed with the holder', async () => {
    const { holder, seat } = await couple();
    await run(pause(holder));
    const seatUser = (await access(seat)).hardware_user_id;

    await run(ended(holder));
    expect(kisi.state.users.has(String(seatUser))).toBe(false);
    expect((await access(seat)).status).toBe('deleted');
  });

  test('HOLDER_PAUSE_CASCADE=off: only the holder is locked', async () => {
    const { holder, seat } = await couple();
    process.env.HOLDER_PAUSE_CASCADE = 'off';
    await run(pause(holder));
    expect(await canOpen(holder)).toBe(false);
    expect(await canOpen(seat)).toBe(true);
  });
});

// ── A member who pays for another plan too ──────────────────────────────────

describe('[P1] real DB — a pause is per plan: another active plan keeps the door', () => {
  test('Couples paused, Student still paying → door stays open; Couples resumes cleanly', async () => {
    await run(purchase('sam', COUPLES));
    await run(purchase('sam', STUDENT));

    await run(pause('sam', COUPLES));
    expect(await canOpen('sam')).toBe(true);
    expect(kisi.adapter.suspendAccess).not.toHaveBeenCalled();
    expect(await sources('sam')).toEqual([
      { source_plan_id: COUPLES, status: 'failed', failure_reason: 'plan_paused' },
      { source_plan_id: STUDENT, status: 'active', failure_reason: null },
    ]);
    expect((await access('sam')).status).toBe('active');
    expect(memberMailer.maybeSendAccessSuspendedEmail).not.toHaveBeenCalled(); // they did not lose the door
    expect(logged('revoke.payment_failed.other_plan_keeps_access')).toHaveLength(1);

    await run(resume('sam', COUPLES));
    expect(await canOpen('sam')).toBe(true);
    expect(await sources('sam')).toEqual([
      { source_plan_id: COUPLES, status: 'active', failure_reason: null },
      { source_plan_id: STUDENT, status: 'active', failure_reason: null },
    ]);
  });

  test('Couples paused, then Student ends → door locks, Kisi account kept; Couples resume opens it', async () => {
    await run(purchase('sam', COUPLES));
    await run(purchase('sam', STUDENT));
    await run(pause('sam', COUPLES));

    await run(ended('sam', STUDENT));
    expect(await kisiExists('sam')).toBe(true);
    expect(await canOpen('sam')).toBe(false);
    expect(await access('sam')).toMatchObject({ status: 'inactive', email: 'sam@example.com' });
    expect(logged('adapter.finalize_revoke.kept_plan_paused')).toHaveLength(1);

    await run(resume('sam', COUPLES));
    expect(await canOpen('sam')).toBe(true);
  });

  test('a paused member who buys another plan gets the door back', async () => {
    await run(purchase('sam', COUPLES));
    await run(pause('sam', COUPLES));
    expect(await canOpen('sam')).toBe(false);

    await run(purchase('sam', STUDENT));
    expect(await canOpen('sam')).toBe(true);
    expect(logged('queue.grant.reenabled_paused_user')).toHaveLength(1);
  });
});

// ── The sweep backstop for a missed resume ──────────────────────────────────

describe('[P1] real DB — the sweep restores a paying member whose resume never arrived', () => {
  test('Wix says the paused Couples plan is paying again → the sweep resumes holder and partner', async () => {
    const { holder, seat } = await couple();
    await run(pause(holder));

    await sweep([order(holder, COUPLES, 'PAYING')]);
    const resumes = eventQueue.add.mock.calls.filter(([, d]) => d.standardEvent.syntheticSource === 'reconciliation.resume_repair');
    expect(resumes).toHaveLength(1);
    expect(resumes[0][1].standardEvent).toMatchObject({ eventType: 'payment.recovered', platformMemberId: holder, planId: COUPLES });

    const [name, data, opts] = resumes[0];
    await run({ id: opts.jobId, name, attemptsMade: 0, opts: { attempts: 5 }, data });
    expect(await canOpen(holder)).toBe(true);
    expect(await canOpen(seat)).toBe(true);
  });

  test('still paused in Wix → the sweep leaves the door locked and queues nothing', async () => {
    const { holder, seat } = await couple();
    await run(pause(holder));
    eventQueue.add.mockClear();

    await sweep([order(holder, COUPLES, 'DECLINED')]);
    expect(eventQueue.add.mock.calls.filter(([, d]) => d.standardEvent.syntheticSource === 'reconciliation.resume_repair')).toHaveLength(0);
    expect(await canOpen(holder)).toBe(false);
    expect(await canOpen(seat)).toBe(false);
  });

  test('RECONCILE_RESUME_REPAIR=off is a kill switch', async () => {
    await run(purchase('dana'));
    await run(pause('dana'));
    process.env.RECONCILE_RESUME_REPAIR = 'off';
    await sweep([order('dana', COUPLES, 'PAYING')]);
    expect(eventQueue.add.mock.calls.filter(([, d]) => d.standardEvent.syntheticSource === 'reconciliation.resume_repair')).toHaveLength(0);
  });
});
