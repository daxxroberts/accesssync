/**
 * ┌─────────────────────────────────────────────────────────────────────────┐
 * │  PRIORITY 1 — CRITICAL PATH (real database)                             │
 * │  Scenario: a member re-buys a plan they already hold, then the OLD      │
 * │  order is cancelled. They are still paying (the new order), so they     │
 * │  must keep the door, the new bill and their Kisi account.               │
 * │                                                                         │
 * │  The re-buy lockout bug (2026-11-05 Couples, 2026-11-10 First           │
 * │  Responder, Jason Phillips 2026-12-07): a plan cancel matched bills     │
 * │  and door rows by PLAN only, never by Wix order. The old order's        │
 * │  cancel took the new order's door and marked the new bill cancelled.    │
 * │                                                                         │
 * │  A Wix plan order id never changes on renewal (verified on all HOG      │
 * │  events 2026-12-07: 117 renewed orders kept their id, every cancel      │
 * │  named the original id). Each renewal adds a bill row with the SAME     │
 * │  order id, so matching on the order is stable however many months in.  │
 * │                                                                         │
 * │  Same harness as real-db-revoke-finalize-paths.test.js: the app's own   │
 * │  SQL against PGlite (production schema), only Kisi/Redis/email faked.   │
 * └─────────────────────────────────────────────────────────────────────────┘
 */

'use strict';

jest.mock('../../db',                         () => require('../helpers/real-db/pglite-db'));
jest.mock('../../adapters/hardware-adapter',  () => require('../helpers/real-db/fake-kisi').adapter);
jest.mock('../../core/redis-utils',           () => ({ getRedisConnection: jest.fn(() => ({})) }));
jest.mock('../../core/webhook-processor',     () => ({ eventQueue: { add: jest.fn(), getJob: jest.fn() } }));
jest.mock('../../core/crypto-utils',          () => ({ decryptApiKey: jest.fn(k => k), encryptApiKey: jest.fn(k => k) }));
jest.mock('../../core/retry-engine',          () => ({ handleFailure: jest.fn() }));
jest.mock('../../core/member-mailer',         () => ({
  maybeSendGrantEmail:            jest.fn(async () => {}),
  captureAccessRemovedContext:    jest.fn(async () => null),
  maybeSendAccessRemovedEmail:    jest.fn(async () => {}),
  maybeSendAccessSuspendedEmail:  jest.fn(async () => {}),
  maybeSendAccessRestoredEmail:   jest.fn(async () => {}),
}));
// Wix's view of which plan orders are ACTIVE. buy() adds the order, cancel() removes it,
// as Wix would. A test can set mockWix.mode to 'unreadable' (the read fails) or plant a
// stale bill by leaving Wix and member_billing out of step.
const mockWix = { active: new Set(), mode: 'ok' };
jest.mock('../../core/wix-order-live', () => ({
  isWixOrderActive: jest.fn(async (_t, id) => (mockWix.mode === 'unreadable' ? null : mockWix.active.has(id))),
}));
jest.mock('bullmq', () => ({
  Worker: jest.fn().mockImplementation(() => ({ on: () => {} })),
  UnrecoverableError: class UnrecoverableError extends Error {},
  DelayedError: class DelayedError extends Error {},
  Queue: jest.fn(),
}));

const realDb        = require('../helpers/real-db/pglite-db');
const kisi          = require('../helpers/real-db/fake-kisi');
const memberMailer  = require('../../core/member-mailer');
const { processJob } = require('../../core/queue-worker');
const { mintTraceId } = require('../../core/trace-context');

const MEMBER = 'wix-member-jason';
const EMAIL  = 'jason@example.com';
const PLAN   = 'plan-individual';
const OTHER  = 'plan-student';
const FRONT  = 'grp-front-door';

let tenantId;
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
});

afterAll(async () => {
  process.stdout.write = originalWrite;
  await realDb.close();
});

beforeAll(() => realDb.reset(), 60000);

beforeEach(async () => {
  logLines = [];
  mockWix.active.clear();
  mockWix.mode = 'ok';
  kisi.reset();
  memberMailer.captureAccessRemovedContext.mockClear();
  await realDb.reset();
  const c = await realDb.query(`INSERT INTO clients (name) VALUES ('Test Gym') RETURNING id`);
  tenantId = c.rows[0].id;
  await realDb.query(
    `INSERT INTO connector_subscriptions (client_id, hardware_platform, hardware_api_key, status)
     VALUES ($1, 'kisi', 'test-kisi-key', 'active')`, [tenantId]);
  for (const [plan, name] of [[PLAN, 'Individual'], [OTHER, 'Student']]) {
    await realDb.query(
      `INSERT INTO plan_mappings (client_id, source_plan_id, hardware_group_id, plan_name, door_name, status, access_type)
       VALUES ($1, $2, $3, $4, 'Front door', 'active', 'group')`, [tenantId, plan, FRONT, name]);
  }
});

let seq = 0;
function job(name, event) {
  seq += 1;
  return {
    id: `job-${seq}`, name, attemptsMade: 0, opts: { attempts: 3 },
    data: {
      tenantId,
      standardEvent: {
        traceId: mintTraceId(), eventId: `evt-${seq}`,
        platformMemberId: MEMBER, sourcePlatform: 'wix',
        email: EMAIL, name: 'Jason Example',
        ...event,
      },
    },
  };
}

const buy = (order, opts = {}) => (mockWix.active.add(order), processJob(job('grant', {
  eventType: 'plan.purchased', planId: opts.plan || PLAN, wixOrderId: order,
  wixSubscriptionId: `sub-${order}`, cycleIndex: opts.cycle || 1,
})));
const cancel = (order, opts = {}) => (mockWix.active.delete(order), processJob(job('revoke', {
  eventType: 'plan.cancelled', planId: opts.plan || PLAN, wixOrderId: order,
  rawEventType: opts.raw || 'wixPricingPlans.orderCanceled',
})));

async function access() {
  const r = await realDb.query(
    `SELECT ma.id, ma.status, ma.hardware_user_id, mm.email
       FROM member_access ma JOIN member_master mm ON mm.id = ma.member_master_id
      WHERE mm.client_id = $1 AND mm.platform_member_id = $2`, [tenantId, MEMBER]);
  return r.rows[0];
}

/** order id → status of its newest cycle's bill */
async function bills() {
  const r = await realDb.query(
    `SELECT DISTINCT ON (wix_order_id) wix_order_id, status
       FROM member_billing WHERE client_id = $1
      ORDER BY wix_order_id, cycle_index DESC`, [tenantId]);
  return Object.fromEntries(r.rows.map(x => [x.wix_order_id, x.status]));
}

/** order id the door row for `plan` is billed to (null when the row is gone) */
async function doorOrder(plan = PLAN) {
  const r = await realDb.query(
    `SELECT mb.wix_order_id
       FROM member_access_sources mas
       LEFT JOIN member_billing mb ON mb.id = mas.billing_id
      WHERE mas.client_id = $1 AND mas.source_plan_id = $2 AND mas.status = 'active'`, [tenantId, plan]);
  return r.rows.length ? r.rows[0].wix_order_id : null;
}

const logged = (event) => logLines.some(l => l.event === event || l.message === event);

async function expectStillIn(a) {
  const now = await access();
  expect(now.status).toBe('active');
  expect(kisi.canOpen(a.hardware_user_id, FRONT)).toBe(true);
  expect(kisi.state.users.has(String(a.hardware_user_id))).toBe(true);
  expect(now.email).toBe(EMAIL);                       // no PII purge
  expect(memberMailer.captureAccessRemovedContext).not.toHaveBeenCalled(); // no "access removed" email
}

describe('[P1] real DB — re-buy of the same plan, then the old order is cancelled', () => {
  test('old order cancels after a re-buy: door, new bill and Kisi account stay; only the old bill is cancelled', async () => {
    await buy('order-old');
    await buy('order-new');
    const a = await access();
    expect(await doorOrder()).toBe('order-new');

    await cancel('order-old');

    await expectStillIn(a);
    expect(await bills()).toEqual({ 'order-old': 'cancelled', 'order-new': 'active' });
    expect(await doorOrder()).toBe('order-new');
    expect(logged('revoke.plan.other_order_keeps_door')).toBe(true);
  });

  test('three renewals in, then a re-buy, then the old order cancels: same result (order ids never change on renewal)', async () => {
    await buy('order-old', { cycle: 1 });
    await buy('order-old', { cycle: 2 });
    await buy('order-old', { cycle: 3 });
    await buy('order-new');
    const a = await access();

    await cancel('order-old');

    await expectStillIn(a);
    expect(await bills()).toEqual({ 'order-old': 'cancelled', 'order-new': 'active' });
    const old = await realDb.query(
      `SELECT cycle_index, status FROM member_billing WHERE wix_order_id = 'order-old' ORDER BY cycle_index`);
    expect(old.rows).toEqual([
      { cycle_index: 1, status: 'completed' },
      { cycle_index: 2, status: 'completed' },
      { cycle_index: 3, status: 'cancelled' },
    ]);
  });

  test('reverse: the NEW order cancels while the old one is still active — door stays, moves to the old order', async () => {
    await buy('order-old');
    await buy('order-new');
    const a = await access();

    await cancel('order-new');

    await expectStillIn(a);
    expect(await bills()).toEqual({ 'order-old': 'active', 'order-new': 'cancelled' });
    expect(await doorOrder()).toBe('order-old');
  });

  test('Wix sends the cancel twice (orderCanceled + orderEnded): the second one changes nothing', async () => {
    await buy('order-old');
    await buy('order-new');
    const a = await access();

    await cancel('order-old');
    await cancel('order-old', { raw: 'wixPricingPlans.orderEnded' });

    await expectStillIn(a);
    expect(await bills()).toEqual({ 'order-old': 'cancelled', 'order-new': 'active' });
  });

  test('then the new order cancels too: now nothing is paying, so the door is removed as before', async () => {
    await buy('order-old');
    await buy('order-new');
    const a = await access();

    await cancel('order-old');
    await cancel('order-new');

    expect(kisi.canOpen(a.hardware_user_id, FRONT)).toBe(false);
    expect(await bills()).toEqual({ 'order-old': 'cancelled', 'order-new': 'cancelled' });
    expect(await doorOrder()).toBeNull();
  });
});

describe('[P1] real DB — behaviour that must NOT change', () => {
  test('the only order cancels: door removed, bill cancelled, member finalized (unchanged)', async () => {
    await buy('order-1');
    const a = await access();

    await cancel('order-1');

    expect(kisi.canOpen(a.hardware_user_id, FRONT)).toBe(false);
    expect(await bills()).toEqual({ 'order-1': 'cancelled' });
    expect((await access()).status).toBe('deleted');
    expect(logged('revoke.plan.other_order_keeps_door')).toBe(false);
  });

  test('a different plan on the same door still keeps the door (DR-034, unchanged)', async () => {
    await buy('order-ind');
    await buy('order-stu', { plan: OTHER });
    const a = await access();

    await cancel('order-ind');

    expect(kisi.canOpen(a.hardware_user_id, FRONT)).toBe(true);
    expect(await bills()).toEqual({ 'order-ind': 'cancelled', 'order-stu': 'active' });
    expect(await doorOrder(PLAN)).toBeNull();
    expect(await doorOrder(OTHER)).toBe('order-stu');
  });

  test('a sweep cancel (synthetic, no order id) with two active orders behaves as before: the plan is removed', async () => {
    await buy('order-old');
    await buy('order-new');
    const a = await access();

    await processJob(job('revoke', {
      eventType: 'plan.cancelled', planId: PLAN,
      synthetic: true, syntheticSource: 'reconciliation.wix_not_paying',
    }));

    expect(kisi.canOpen(a.hardware_user_id, FRONT)).toBe(false);
    expect(logged('revoke.plan.other_order_keeps_door')).toBe(false);
  });

  test('a cancel naming an order that was never paid (abandoned checkout) does not touch the paying order', async () => {
    await buy('order-paid');
    const a = await access();

    await cancel('order-draft');

    await expectStillIn(a);
    expect(await bills()).toEqual({ 'order-paid': 'active' });
  });
});

// Replays of the two real lockouts, event order as Wix sent them (HOG webhook_log; ids shortened).
describe('[P1] real DB — replay of the November lockouts', () => {
  test('2026-11-05 Couples: bought Sep 29, renewal failed Oct 29, re-bought Oct 29, old order cancelled Nov 5', async () => {
    await buy('ccffa1d5', { cycle: 1 });           // Sep 29 purchase
    await buy('e1536a5a', { cycle: 1 });           // Oct 29 re-buy (old one in grace)
    const a = await access();

    await cancel('ccffa1d5');                                            // Nov 5 orderCanceled
    await cancel('ccffa1d5', { raw: 'wixPricingPlans.orderEnded' });     // same second
    await expectStillIn(a);

    await buy('e1536a5a', { cycle: 2 });           // Nov 29 renewal of the new order
    await expectStillIn(a);
    expect(await bills()).toEqual({ ccffa1d5: 'cancelled', e1536a5a: 'active' });
  });

  test('2026-11-10 First Responder: bought Oct 3, renewal failed Nov 3, re-bought Nov 3, old order cancelled Nov 10', async () => {
    await buy('5fd899d8', { cycle: 1 });
    await buy('147721fe', { cycle: 1 });
    const a = await access();

    await cancel('5fd899d8');
    await cancel('5fd899d8', { raw: 'wixPricingPlans.orderEnded' });

    await expectStillIn(a);
    expect(await bills()).toEqual({ '5fd899d8': 'cancelled', '147721fe': 'active' });
    expect(await doorOrder()).toBe('147721fe');
  });
});

// Team review 2026-12-08 (blast radius). Live data showed two old orders (ccffa1d5 Couples,
// 5fd899d8 First Responder) still 'active' in member_billing although Wix cancelled them in
// November. The guard must not let such a stale bill keep a door.
describe('[P1] real DB — stale bills and Wix outages', () => {
  test('stale bill: the old order is cancelled in Wix but its bill still says active — when the real order cancels, the door goes', async () => {
    await buy('ccffa1d5');
    await buy('e1536a5a');
    mockWix.active.delete('ccffa1d5');      // Wix cancelled it; AccessSync never marked the bill (pre-fix bug)
    const a = await access();

    await cancel('e1536a5a');

    expect(kisi.canOpen(a.hardware_user_id, FRONT)).toBe(false);
    expect((await access()).status).toBe('deleted');
    expect(logged('revoke.plan.other_order_bill_stale')).toBe(true);
    expect(await bills()).toEqual({ ccffa1d5: 'cancelled', e1536a5a: 'cancelled' }); // stale bill made honest
    expect(logged('revoke.plan.other_order_keeps_door')).toBe(false);
  });

  test('Wix cannot be read during a re-buy cancel: the door stays (a Wix outage never removes a payer)', async () => {
    await buy('order-old');
    await buy('order-new');
    const a = await access();
    mockWix.mode = 'unreadable';

    await cancel('order-old');

    await expectStillIn(a);
    expect(await bills()).toEqual({ 'order-old': 'cancelled', 'order-new': 'active' });
  });

  test('Wix is never asked when there is no second order (the normal cancel adds no Wix call)', async () => {
    const { isWixOrderActive } = require('../../core/wix-order-live');
    isWixOrderActive.mockClear();
    await buy('order-1');
    await cancel('order-1');
    expect(isWixOrderActive).not.toHaveBeenCalled();
  });
});

describe('[P1] real DB — what the screens read after a re-buy cancel', () => {
  test('exactly one active bill and one door row for the plan (Members page shows one Individual plan, one rate)', async () => {
    await buy('order-old', { cycle: 1 });
    await buy('order-old', { cycle: 2 });
    await buy('order-new');
    await cancel('order-old');

    const active = await realDb.query(
      `SELECT wix_order_id FROM member_billing WHERE client_id = $1 AND plan_id = $2 AND status = 'active'`,
      [tenantId, PLAN]);
    expect(active.rows.map(r => r.wix_order_id)).toEqual(['order-new']);
    const doors = await realDb.query(
      `SELECT count(*)::int n FROM member_access_sources WHERE client_id = $1 AND source_plan_id = $2 AND status = 'active'`,
      [tenantId, PLAN]);
    expect(doors.rows[0].n).toBe(1);
  });

  test('a renewal of the new order after the old cancel keeps working (bill cycle 2 lands on the live order)', async () => {
    await buy('order-old');
    await buy('order-new');
    const a = await access();
    await cancel('order-old');
    await buy('order-new', { cycle: 2 });

    await expectStillIn(a);
    expect(await doorOrder()).toBe('order-new');
  });
});
