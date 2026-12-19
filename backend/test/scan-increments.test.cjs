'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Chain, ethers, transfer } = require('../chain.cjs');
const { Merchant } = require('../merchant.cjs');
const { Store } = require('../store.cjs');
const addr = n => ethers.getAddress(ethers.toBeHex(n, 20));
const token = addr(4444);
const config = { chainId: 31337, startBlock: 1, rpcUrl: 'https://rpc.invalid/', confirmations: 2,
  factory: addr(4445), payout: addr(4446), tokens: [{ address: token, decimals: 6, symbol: 'TEST' }] };

test('log windows cover all addresses once, retry a limited page at the same offset, and fail closed', async () => {
  const orders = Array.from({ length: 1000 }, (_, i) => ({ address: addr(i + 1), status: i % 2 ? 'PAID' : 'EXPIRED' }));
  const targets = orders.map(o => ethers.zeroPadValue(o.address, 32));
  let calls = [], limit = Infinity;
  const chain = { config, logs: Chain.prototype.logs, provider: { async getLogs({ address, topics }) {
    assert.deepEqual(address, [token]); assert.equal(topics[0], transfer.getEvent('Transfer').topicHash);
    const page = topics[2]; calls.push(page.length);
    if (calls.length > 1 && page.length > limit) throw Error('RPC_LIMIT');
    return page;
  } } };
  assert.deepEqual(await chain.logs(1, 10, orders), targets); assert.deepEqual(calls, [400, 400, 200]);
  calls = []; assert.deepEqual(await chain.logs(1, 200, orders), targets); assert.deepEqual(calls, Array(10).fill(100));
  calls = []; limit = 100;
  assert.deepEqual(await chain.logs(1, 10, orders), targets); assert.deepEqual(calls, [400, 400, ...Array(6).fill(100)]);
  calls = []; assert.deepEqual(await chain.logs(11, 12, orders), targets); assert.deepEqual(calls, Array(10).fill(100));
  limit = 0; await assert.rejects(chain.logs(13, 14, orders), /RPC_LIMIT/);
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-increments-'));
  const store = new Store(dir), merchant = new Merchant(store);
  t.after(() => { merchant.close(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const chain = merchant.chain = { config, height: 1, events: [], async head() { return this.height; },
    async identity() {}, async block(number) { return { number, hash: 'hash-' + number, timestamp: Math.floor(Date.now() / 1000) }; },
    async logs(from, to, orders) { return this.events.filter(l => l.blockNumber >= from && l.blockNumber <= to
      && orders.some(o => ethers.zeroPadValue(o.address, 32) === l.topics[2])); }, close() {},
    factory: { predictAddress: async hash => ethers.getAddress(hash.slice(0, 42)) } };
  function pay(order, blockNumber, value) {
    const event = transfer.encodeEventLog(transfer.getEvent('Transfer'), [addr(555), order.address, value]);
    chain.events.push({ ...event, address: token, index: 0, blockNumber, blockHash: 'hash-' + blockNumber,
      transactionHash: ethers.toBeHex(chain.events.length + 1, 32) });
  }
  return { merchant, store, chain, pay };
}

test('settled ledger is not reread until another deposit, expiry or rollback; confirmations still progress', async t => {
  const { merchant, store, chain, pay } = fixture(t);
  const a = await merchant.create({ reference: 'A', token, amount: '1' });
  const b = await merchant.create({ reference: 'B', token, amount: '1' });
  pay(a, 1, 1000000n); await merchant.scan(); assert.equal(store.order(a.id).status, 'CONFIRMING');
  chain.height++; await merchant.scan(); assert.equal(store.order(a.id).status, 'PAID');
  let reads = 0, writes = 0;
  for (const name of ['deposits', 'depositsByOrder', 'saveOrder']) {
    const orig = store[name].bind(store);
    store[name] = (...args) => { if (name === 'saveOrder') writes++; else reads++; return orig(...args); };
  }
  chain.height++; await merchant.scan(); assert.deepEqual({ reads, writes }, { reads: 0, writes: 0 });
  store.saveOrder({ ...b, expiresAt: Date.now() - 5000 }); await merchant.scan();
  assert.equal(store.order(b.id).status, 'EXPIRED');
  pay(a, 4, 1n); pay(b, 4, 2n); chain.height = 4; await merchant.scan();
  assert.equal(store.order(b.id).lateUnits, '2'); assert.equal(store.order(b.id).status, 'LATE_PAYMENT');
  assert.equal(store.order(a.id).receivedUnits, '1000001');
  chain.height++; await merchant.scan(); assert.equal(store.order(a.id).status, 'OVERPAID');
  chain.events = []; store.rollbackAfter(3); await merchant.scan();
  assert.equal(store.order(a.id).status, 'PAID'); assert.equal(store.order(a.id).generation, 1);
  assert.equal(store.order(b.id).status, 'EXPIRED');
});

test('a deposit in an intermediate backfill window survives an empty final window and failed RPC', async t => {
  const { merchant, store, chain, pay } = fixture(t);
  const o = await merchant.create({ reference: 'C', token, amount: '1' });
  await merchant.scan(); pay(o, 88, 1000000n); chain.height = 220;
  await merchant.scan(); assert.equal(store.get('cursor'), 201); assert.equal(merchant.syncHealthy(), false);
  const logs = chain.logs; chain.logs = async () => { throw Error('RPC_DOWN'); };
  await assert.rejects(merchant.scan(), /RPC_DOWN/); assert.equal(store.get('cursor'), 201);
  chain.logs = logs; await merchant.scan(); assert.equal(store.order(o.id).status, 'PAID'); assert.equal(merchant.syncHealthy(), true);
});
