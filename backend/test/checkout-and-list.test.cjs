'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const QRCode = require('qrcode');
const { start } = require('../server.cjs');
const { apiKey } = require('./helpers/auth.cjs');

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upay-checkout-'));
  const app = await start({ dir, port: 0, pollMs: 0, epay: null });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { merchant, store } = app;
  const addr = n => '0x' + n.toString(16).padStart(40, '0');
  const token = addr(1);
  merchant.chain = { config: { chainId: 31337, factory: addr(2), payout: addr(3), confirmations: 2,
    tokens: [{ address: token, decimals: 18, symbol: 'TEST' }] }, identity: async () => {}, head: async () => 100,
    factory: { predictAddress: async hash => hash.slice(0, 42) }, close() {} };
  store.set('cursor', 100); store.set('lastHead', 100); store.set('lastSync', Date.now());
  const create = reference => merchant.create({ reference, token, amount: '10' });
  const o = await create('ORDER-1');
  const get = suffix => fetch(app.url + '/api/pay/' + o.publicToken + suffix);
  const read = async () => (await get('')).json();
  const headers = { Authorization: 'Bearer ' + apiKey(dir), 'Content-Type': 'application/json' };
  return { app, store, merchant, create, o, token, get, read, headers };
}

test('the actual QR encodes each current remainder, including unconfirmed amounts and one wei', async t => {
  const { get, read, store, merchant, o, token } = await fixture(t);
  const unit = 10n ** 18n;
  const receive = (id, amount) => {
    store.deposit({ eventId: id, orderId: o.id, token, blockNumber: 100,
      amount: String(amount), timestamp: Math.floor(Date.now() / 1000) });
    store.transaction(() => merchant.recalculate(100));
  };
  const check = async due => {
    const view = await read();
    assert.equal(view.canPay, true); assert.equal(view.remainingUnits, String(due));
    const r = await get('/qr?due=' + due);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), await QRCode.toString(`ethereum:${token}@31337/transfer?address=${o.address}&uint256=${due}`,
      { type: 'svg', margin: 2, width: 240 }));
    return view;
  };
  await check(10n * unit);
  receive('a', 3n * unit); const first = await check(7n * unit);
  assert.equal(first.status, 'PARTIAL'); assert.equal(first.confirmedAmount, '0.0');
  const version = store.order(o.id).stateVersion;
  receive('b', 2n * unit); await check(5n * unit);
  assert.equal(store.order(o.id).stateVersion, version);
  assert.equal((await get('/qr?due=' + 7n * unit)).status, 409);
  receive('c', 5n * unit - 1n); await check(1n);
  receive('d', 1n); assert.equal((await read()).status, 'CONFIRMING');
  assert.equal((await get('/qr')).status, 409);
  merchant.recalculate(101); assert.equal((await read()).status, 'PAID');
  assert.equal((await get('/qr')).status, 409);
  store.rollbackAfter(99); merchant.recalculate(99); store.set('lastHead', 99);
  await check(10n * unit);
});

test('QR and public view fail closed on expiry before the next scan, failed sync and closed statuses', async t => {
  const { get, read, store, o } = await fixture(t);
  const blocked = async () => { assert.equal((await read()).canPay, false); assert.equal((await get('/qr')).status, 409); };
  store.set('syncError', 'RETRY'); await blocked(); store.set('syncError', null);
  store.set('cursor', 98); await blocked(); store.set('cursor', 100);
  store.set('lastSync', Date.now() - 61000); await blocked(); store.set('lastSync', Date.now());
  store.saveOrder({ ...o, expiresAt: Date.now() - 1 }); await blocked();
  for (const status of ['CONFIRMING', 'PAID', 'OVERPAID', 'EXPIRED', 'LATE_PAYMENT']) {
    store.saveOrder({ ...o, status }); await blocked();
  }
});

test('one batched order response equals detail, preserves redactions; no writes on an unchanged scan', async t => {
  const { app, headers, merchant, store, create, o, token } = await fixture(t);
  const second = await create('ORDER-2');
  store.saveJob({ id: 'job-1', state: 'CANCELLED', orderIds: [o.id, second.id] });
  store.saveJob({ id: 'job-2', state: 'PREPARED', orderIds: [o.id], externalWallet: true, transaction: {}, data: 'synthetic' });
  store.deposit({ eventId: 'a', orderId: o.id, blockNumber: 99, amount: '3', timestamp: Math.floor(Date.now() / 1000), token });
  merchant.recalculate(100);
  const expected = store.orders().map(x => merchant.detail(x));
  let reads = 0, writes = 0;
  const jobs = store.jobs.bind(store), save = store.saveOrder.bind(store);
  store.jobs = () => { ++reads; return jobs(); };
  store.saveOrder = value => { ++writes; save(value); };
  const r = await fetch(app.url + '/api/orders', { headers }); assert.equal(r.status, 200);
  const list = await r.json(); assert.deepEqual(list, JSON.parse(JSON.stringify(expected)));
  assert.equal(reads, 1);
  const prepared = list.find(x => x.id === o.id).collectionJobs.find(j => j.id === 'job-2');
  assert.equal(prepared.data, undefined); assert.equal(prepared.transaction, undefined);
  merchant.recalculate(100); assert.equal(writes, 0);
  store.rollbackAfter(98); merchant.recalculate(98); assert.equal(writes, 1);
  assert.equal(store.order(o.id).status, 'WAITING');
  save({ ...second, expiresAt: Date.now() - 1000 }); merchant.recalculate(99);
  assert.equal(store.order(second.id).status, 'EXPIRED'); assert.equal(writes, 2);
});

test('same-event requeue is rejected while in flight; a different retry survives the previous queue snapshot', { timeout: 10000 }, async t => {
  const { app, store, create, o, headers } = await fixture(t);
  const other = await create('ORDER-2');
  for (const x of [o, other]) {
    store.saveOrder({ ...x, paid: true, generation: 1, stateVersion: 1, status: 'PAID' });
    store.notify({ id: x.id, state: 'PENDING', attempts: 7, nextAttempt: 0, orderId: x.id,
      payload: { id: x.id, type: 'payment.paid', paymentGeneration: 1, stateVersion: 1 } });
  }
  const retry = id => fetch(`${app.url}/api/notifications/${id}/retry`, { method: 'POST', headers, body: '{}' });
  const begin = Promise.withResolvers(), result = Promise.withResolvers();
  app.hooks.send = n => { if (n.id === o.id) { begin.resolve(); return result.promise; } return false; };
  const pending = app.hooks.tick();
  await Promise.race([begin.promise, pending.then(() => { throw new Error('first delivery never started'); })]);
  try {
    const r = await retry(o.id); assert.equal(r.status, 409); assert.equal((await r.json()).error, 'NOTIFICATION_IN_FLIGHT');
    assert.equal((await retry(other.id)).status, 200);
  } finally { result.resolve(false); await pending; }
  assert.equal(store.notification(other.id).attempts, 1); assert.equal(store.notification(other.id).state, 'PENDING');
  assert.equal(store.notification(o.id).state, 'FAILED'); assert.equal((await retry(o.id)).status, 200);
  app.hooks.send = async () => true; await app.hooks.tick();
  const delivered = store.notification(o.id); assert.equal(delivered.state, 'DELIVERED');
  assert.equal(delivered.attempts, 1); assert.equal(delivered.payload.id, o.id);
  assert.equal((await retry(o.id)).status, 409);
});
