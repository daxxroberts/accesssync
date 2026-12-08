/**
 * PRIORITY 1 — the re-buy guard's Wix check (core/wix-order-live.js).
 * true = Wix lists the order ACTIVE; false = Wix read fully, order not ACTIVE (stale bill);
 * null = could not ask, and the caller keeps the door (a Wix outage never removes a payer).
 */
'use strict';

jest.mock('../../db', () => ({ query: jest.fn() }));
jest.mock('../../core/crypto-utils', () => ({ decryptApiKey: jest.fn(k => `dec:${k}`) }));
jest.mock('../../adapters/wix/wix-plans-api', () => ({ listActiveOrders: jest.fn() }));
jest.mock('../../core/logger', () => {
  const l = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { log: l };
});

const db = require('../../db');
const { listActiveOrders } = require('../../adapters/wix/wix-plans-api');
const { log } = require('../../core/logger');
const { isWixOrderActive } = require('../../core/wix-order-live');

beforeEach(() => {
  jest.clearAllMocks();
  db.query.mockResolvedValue({ rows: [{ source_api_key: 'enc', source_site_id: 'site-1' }] });
});

describe('[P1] re-buy guard — ask Wix whether the other order is still ACTIVE', () => {
  test('order listed ACTIVE (REST id) → true, using the client\'s decrypted key and site', async () => {
    listActiveOrders.mockResolvedValue([{ rawOrder: { id: 'other' } }, { rawOrder: { id: 'new' } }]);
    await expect(isWixOrderActive('t1', 'new')).resolves.toBe(true);
    expect(listActiveOrders).toHaveBeenCalledWith('dec:enc', 'site-1');
    expect(db.query.mock.calls[0][1]).toEqual(['t1']);
  });

  test('order listed under _id → true', async () => {
    listActiveOrders.mockResolvedValue([{ rawOrder: { _id: 'new' } }]);
    await expect(isWixOrderActive('t1', 'new')).resolves.toBe(true);
  });

  test('order not in Wix\'s ACTIVE list (cancelled in Wix, stale bill) → false', async () => {
    listActiveOrders.mockResolvedValue([{ rawOrder: { id: 'something-else' } }]);
    await expect(isWixOrderActive('t1', 'ccffa1d5')).resolves.toBe(false);
  });

  test('Wix read fails → null, logged, never throws', async () => {
    listActiveOrders.mockRejectedValue(Object.assign(new Error('503'), { statusCode: 503 }));
    await expect(isWixOrderActive('t1', 'new')).resolves.toBeNull();
    expect(log.warn).toHaveBeenCalledWith('wix.order_live_check.unavailable',
      expect.objectContaining({ reason: 'wix_read_failed', errorCode: 503 }));
  });

  test('client has no Wix key or site → null without calling Wix', async () => {
    db.query.mockResolvedValue({ rows: [{ source_api_key: null, source_site_id: 'site-1' }] });
    await expect(isWixOrderActive('t1', 'new')).resolves.toBeNull();
    expect(listActiveOrders).not.toHaveBeenCalled();
  });

  test('missing order id → null', async () => {
    await expect(isWixOrderActive('t1', null)).resolves.toBeNull();
    expect(db.query).not.toHaveBeenCalled();
  });
});
