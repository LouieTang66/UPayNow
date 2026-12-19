import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { OPEN_NETWORKS } from '../backend/deployment-networks.cjs';
import { orderCollection } from './src/shared/status.js';
import { chainName, CHAINS } from './src/shared/format.js';

const hash = '0xAa', token = '0xBb';
const invoice = { status: 'PAID', orderHash: hash, token, receivedUnits: '10' };
function job(ca = token, name = 'Collected', h = hash) {
  return { state: 'MINED', outcome: 'SUCCESS', blockNumber: 30,
    pairs: [{ orderIdHash: h, token: ca }], events: [{ name, orderHash: h, token: ca, amount: '10' }] };
}

test('collection is scoped to invoice hash AND token, not the latest batch result', () => {
  const other = job('0xCC'), wrong = { ...job('0x33', 'WrongTokenCollected'), wrongToken: '0x33' };
  const check = (...collectionJobs) => orderCollection({ ...invoice, collectionJobs });
  assert.equal(check(other, wrong).label, '未归集');
  assert.equal(check(job(token, 'Collected', '0xFF')).swept, undefined);
  assert.equal(check(other, wrong, job('0xbb', 'Collected', '0xaa')).swept, true);
  const batch = job(token, 'CollectFailed'); batch.events.push(...other.events);
  assert.equal(check(batch).label, '归集失败');
  assert.equal(check({ ...job(), events: other.events }).swept, undefined);
  const scoped = { ...invoice, chainId: 56, factory: '0xA1' };
  for (const patch of [{ chainId: 196 }, { factory: '0xa2' }, { recoveryOnly: true }]) {
    assert.equal(orderCollection({ ...scoped, collectionJobs: [{ ...job(), ...patch }] }).swept, undefined);
  }
  assert.equal(check({ ...job(), pairs: undefined }).swept, true);
  assert.equal(check({ ...job(), outcome: 'REVERTED' }).swept, undefined);
  assert.equal(check({ ...job(), state: 'UNKNOWN' }).swept, undefined);
});

test('new incoming transfers reopen a previous successful collection for balance checks', () => {
  const o = { ...invoice, collectionJobs: [job()] };
  assert.equal(orderCollection(o).swept, true);
  assert.equal(orderCollection({ ...o, receivedUnits: '11' }).label, '需核对余额');
  assert.equal(orderCollection({ ...o, deposits: [{ token, blockNumber: 31 }] }).label, '需核对余额');
  assert.equal(orderCollection({ ...o, deposits: [{ token: '0xCC', blockNumber: 31 }] }).swept, true);
});

test('checkout covers every admitted network and renders the two testnet notices in English', async () => {
  const bundle = await build({ entryPoints: [new URL('./src/shared/i18n.js', import.meta.url).pathname],
    bundle: true, write: false, platform: 'browser', format: 'esm' });
  const i18n = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  i18n.setLanguage('en');
  assert.equal(chainName(654321), 'Chain 654321');
  for (const network of OPEN_NETWORKS) {
    const name = chainName(network.chainId);
    assert.equal(name, network.name); assert.equal(CHAINS[network.chainId].native, network.nativeSymbol);
    const text = i18n.translate(`向此地址转入 TEST（${name}）`);
    assert.ok(text.includes(name.split('（')[0]));
    assert.doesNotMatch(text, /[\u4e00-\u9fff]/);
    if (name.includes('测试网')) assert.match(text, /\(Testnet\)/);
  }
});
