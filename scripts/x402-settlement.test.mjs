import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requirePayment, paymentRequirements, __testing as x402 } from '../worker/x402.js';
import { settlementOutcome } from '../worker/settlement.js';
import { handleRevenue } from '../worker/revenue.js';
import { topicAddress, TRANSFER_TOPIC } from './x402-receipt.mjs';

const PAY_TO = '0x48934cDA4F8f3F692d4deEED3D2B4f15852E2424';
const PAYER = '0x857b06519E91e3A54538791bDbb0E22373e36b66';
const NONCE = `0x${'ab'.repeat(32)}`;
const TX = `0x${'cd'.repeat(32)}`;
const USED_TOPIC = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5';
const NONCE_KEY = `x402:nonce:eip155:84532:${NONCE}`;
const INTENT_KEY = `x402:intent:eip155:84532:${NONCE}`;
const RESOURCE = { url: 'https://index.example/api/audit', mimeType: 'application/json' };
const CFG = {
  base: 'https://index.example',
  payments: {
    x402_address: PAY_TO,
    x402: {
      active: 'testnet',
      profiles: {
        testnet: {
          facilitator_url: 'https://facilitator.example',
          network: 'eip155:84532',
          asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
          rpc_url: 'https://rpc.example',
        },
      },
    },
  },
};

function memoryKv({ rejectPut = () => false } = {}) {
  const store = new Map();
  return {
    store,
    async get(key) { return store.get(key)?.value ?? null; },
    async put(key, value, options = {}) {
      if (rejectPut(key, value)) throw new Error('KV PUT failed: 429');
      store.set(key, { value, metadata: options.metadata });
    },
    async delete(key) { store.delete(key); },
    async list({ prefix }) {
      const keys = [...store].filter(([name]) => name.startsWith(prefix))
        .map(([name, { metadata }]) => ({ name, metadata }));
      return { keys, list_complete: true };
    },
  };
}

const ledger = (kv) => [...kv.store].filter(([key]) => key.startsWith('revenue:')).map(([, row]) => row.metadata);

function signedPayment({ signature = '0x11', validBefore = Math.floor(Date.now() / 1000) + 60 } = {}) {
  return x402.b64encode({
    x402Version: 2,
    accepted: paymentRequirements(CFG, '50000'),
    payload: {
      signature,
      authorization: { from: PAYER, to: PAY_TO, value: '50000', validAfter: '0', validBefore: String(validBefore), nonce: NONCE },
    },
  });
}

const chainLogs = ({ transferTo = PAY_TO, value = 50000 } = {}) => [
  { topics: [USED_TOPIC, topicAddress(PAYER), NONCE], data: '0x', transactionHash: TX, logIndex: '0x4' },
  { topics: [TRANSFER_TOPIC, topicAddress(PAYER), topicAddress(transferTo)], data: `0x${value.toString(16)}`, transactionHash: TX, logIndex: '0x5' },
];

function stubNetwork({ settle, authorizationUsed = false, logs = [], rpcDown = false }) {
  const calls = { verify: 0, settle: 0, rpc: [] };
  const original = globalThis.fetch;
  const answer = (body, status = 200) => new Response(JSON.stringify(body), { status });
  globalThis.fetch = async (url, init) => {
    if (url.endsWith('/verify')) {
      calls.verify += 1;
      return answer({ isValid: true });
    }
    if (url.endsWith('/settle')) {
      calls.settle += 1;
      return settle(answer);
    }
    if (rpcDown) throw new Error('rpc down');
    const { method, params } = JSON.parse(init.body);
    calls.rpc.push(method);
    const now = Math.floor(Date.now() / 1000);
    const results = {
      eth_call: () => `0x${(authorizationUsed ? '1' : '0').padStart(64, '0')}`,
      eth_getBlockByNumber: () => (params[0] === 'latest'
        ? { number: '0x100000', timestamp: `0x${now.toString(16)}` }
        : { number: params[0], timestamp: `0x${(now - 1000).toString(16)}` }),
      eth_getLogs: () => logs,
    };
    return answer({ jsonrpc: '2.0', id: 1, result: results[method]() });
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

async function pay(kv, network, payment = signedPayment()) {
  const { calls, restore } = stubNetwork(network);
  const originalError = console.error;
  console.error = () => {};
  try {
    const request = new Request(RESOURCE.url, { method: 'POST', headers: { 'PAYMENT-SIGNATURE': payment } });
    const gate = await requirePayment(request, { PAYMENTS: kv }, CFG, { amountAtomic: '50000', resource: RESOURCE });
    return { gate, calls };
  } finally {
    restore();
    console.error = originalError;
  }
}

const timeout = () => { throw new DOMException('aborted', 'AbortError'); };
const settled = (answer) => answer({ success: true, transaction: TX, network: 'eip155:84532', payer: PAYER });
const code = async (gate) => (await gate.response.json()).code;

test('a normal settlement is recorded once and leaves no open intent', async () => {
  const kv = memoryKv();
  const { gate, calls } = await pay(kv, { settle: settled });
  assert.equal(gate.paid, true);
  assert.equal(calls.settle, 1);
  assert.deepEqual(calls.rpc, []);
  assert.equal(ledger(kv).length, 1);
  assert.equal(ledger(kv)[0].transaction, TX);
  assert.equal(kv.store.has(INTENT_KEY), false);

  const replay = await pay(kv, { settle: settled });
  assert.equal(replay.gate.response.status, 402);
  assert.equal(replay.calls.settle, 0);
});

test('a settle timeout keeps a record and asks for the same payment again', async () => {
  const kv = memoryKv();
  const { gate } = await pay(kv, { settle: timeout });
  assert.equal(gate.response.status, 503);
  assert.equal(gate.response.headers.get('retry-after'), '60');
  assert.equal(await code(gate), 'settlement_unconfirmed');
  assert.equal(kv.store.get(INTENT_KEY).metadata.payer, PAYER);
});

test('a retry after a timeout that did settle returns the paid result without a second charge', async () => {
  const kv = memoryKv();
  const payment = signedPayment();
  await pay(kv, { settle: timeout }, payment);
  const { gate, calls } = await pay(kv, { settle: settled, authorizationUsed: true, logs: chainLogs() }, payment);
  assert.equal(gate.paid, true);
  assert.equal(gate.settlement.transaction, TX);
  assert.equal(calls.settle, 0);
  assert.equal(ledger(kv).length, 1);
  assert.equal(kv.store.has(INTENT_KEY), false);

  const again = await pay(kv, { settle: settled }, payment);
  assert.equal(again.gate.response.status, 402);
});

test('a retry after a timeout that did not settle settles the same authorization', async () => {
  const kv = memoryKv();
  const payment = signedPayment();
  await pay(kv, { settle: timeout }, payment);
  const { gate, calls } = await pay(kv, { settle: settled }, payment);
  assert.equal(gate.paid, true);
  assert.equal(calls.settle, 1);
  assert.equal(ledger(kv).length, 1);
});

test('a retry while the chain cannot be read never asks for a new payment', async () => {
  const kv = memoryKv();
  const payment = signedPayment();
  await pay(kv, { settle: timeout }, payment);
  const { gate, calls } = await pay(kv, { settle: settled, rpcDown: true }, payment);
  assert.equal(await code(gate), 'settlement_unconfirmed');
  assert.equal(calls.settle, 0);
  assert.equal(kv.store.has(INTENT_KEY), true);
});

test('a used authorization that did not pay us is not accepted as payment', async () => {
  for (const logs of [[], chainLogs({ transferTo: PAYER }), chainLogs({ value: 1 })]) {
    const kv = memoryKv();
    const payment = signedPayment();
    await pay(kv, { settle: timeout }, payment);
    const { gate } = await pay(kv, { settle: settled, authorizationUsed: true, logs }, payment);
    assert.equal(gate.paid, false);
    assert.equal(ledger(kv).length, 0);
  }
});

test('another signature cannot claim an earlier payment', async () => {
  const kv = memoryKv();
  await pay(kv, { settle: timeout });
  const { gate } = await pay(kv, { settle: settled, authorizationUsed: true, logs: chainLogs() }, signedPayment({ signature: '0x22' }));
  assert.equal(gate.response.status, 402);
  assert.equal(kv.store.has(INTENT_KEY), true);
});

test('an expired authorization that never settled is closed and a new payment is requested', async () => {
  const kv = memoryKv();
  const payment = signedPayment({ validBefore: Math.floor(Date.now() / 1000) - 600 });
  await pay(kv, { settle: timeout }, payment);
  const { gate, calls } = await pay(kv, { settle: settled }, payment);
  assert.equal(gate.response.status, 402);
  assert.equal(calls.settle, 0);
  assert.equal(kv.store.has(INTENT_KEY), false);
});

test('a definite rejection is a 402 that leaves no record', async () => {
  const kv = memoryKv();
  const { gate } = await pay(kv, { settle: (answer) => answer({ success: false, errorReason: 'insufficient_funds', transaction: '' }) });
  assert.equal(gate.response.status, 402);
  assert.equal(kv.store.size, 0);
});

test('a rejection of an authorization that is already used on chain keeps the record', async () => {
  const kv = memoryKv();
  const { gate } = await pay(kv, {
    settle: (answer) => answer({ success: false, errorReason: 'invalid_exact_evm_nonce_already_used', transaction: '' }),
    authorizationUsed: true,
    logs: chainLogs(),
  });
  assert.equal(await code(gate), 'settlement_unconfirmed');
  assert.equal(kv.store.has(INTENT_KEY), true);
});

test('a KV error on the spent marker after settlement still delivers and records the payment', async () => {
  const kv = memoryKv({ rejectPut: (key, value) => key === NONCE_KEY && value !== 'reserved' });
  const { gate } = await pay(kv, { settle: settled });
  assert.equal(gate.paid, true);
  assert.equal(gate.settlement.transaction, TX);
  assert.equal(ledger(kv).length, 1);
});

test('a KV error on the revenue record keeps the intent as the record of the charge', async () => {
  const kv = memoryKv({ rejectPut: (key) => key.startsWith('revenue:') });
  const { gate } = await pay(kv, { settle: settled });
  assert.equal(gate.paid, true);
  assert.equal(kv.store.get(INTENT_KEY).metadata.nonce, NONCE);
});

test('nothing is settled when the attempt cannot be recorded first', async () => {
  const kv = memoryKv({ rejectPut: (key) => key === INTENT_KEY });
  const { gate, calls } = await pay(kv, { settle: settled });
  assert.equal(await code(gate), 'ledger_unavailable');
  assert.equal(calls.settle, 0);
  assert.equal(kv.store.size, 0);
});

test('a retry during processing is told to wait, not to pay again', async () => {
  const kv = memoryKv();
  await kv.put(NONCE_KEY, 'reserved');
  const { gate, calls } = await pay(kv, { settle: settled });
  assert.equal(gate.response.status, 409);
  assert.equal(await code(gate), 'payment_in_progress');
  assert.equal(calls.verify, 0);
});

test('only a clear refusal counts as not settled', () => {
  assert.equal(settlementOutcome({ status: 200, json: { success: true } }), 'settled');
  assert.equal(settlementOutcome({ status: 200, json: { success: false, errorReason: 'insufficient_funds' } }), 'rejected');
  assert.equal(settlementOutcome({ status: 401, json: { errorType: 'unauthorized' } }), 'rejected');
  assert.equal(settlementOutcome({ status: 429, json: null }), 'rejected');
  assert.equal(settlementOutcome({ status: 502, json: null }), 'unknown');
  assert.equal(settlementOutcome({ status: 200, json: null }), 'unknown');
  assert.equal(settlementOutcome({ status: 200, json: { success: false, transaction: TX } }), 'unknown');
  assert.equal(settlementOutcome({ status: 200, json: { success: false, errorReason: 'transaction_confirmation_timed_out' } }), 'unknown');
});

test('the revenue feed lists unconfirmed payments outside the total', async () => {
  const kv = memoryKv();
  await pay(kv, { settle: timeout });
  const read = async () => (await handleRevenue(
    new Request('https://index.example/api/revenue.json', { headers: { authorization: 'Bearer sekret' } }),
    { DASHBOARD_TOKEN: 'sekret', PAYMENTS: kv }, null,
  )).json();
  const open = await read();
  assert.equal(open.settlements, 0);
  assert.equal(open.unconfirmed.length, 1);
  assert.equal(open.unconfirmed[0].amount, '0.05');

  await kv.put('revenue:x', '', { metadata: { ...kv.store.get(INTENT_KEY).metadata, transaction: TX } });
  assert.deepEqual((await read()).unconfirmed, []);
});
