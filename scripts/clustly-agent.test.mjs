import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { criteriaHash, hashMatches, targetFrom, tick, Ledger } from './clustly-agent.mjs';
import { CHECK_META, V2_WEIGHTS } from '../worker/audit.js';

const SCORE = {
  ok: true,
  url: 'https://buyer.example/',
  audited_at: '2026-08-05T00:00:00.000Z',
  letter: 'F', score: 4, max_score: 100, grade: 'invisible to agents',
  check_set: 'v2', passed: 1, total_checks: 20,
  checks: [
    ...Object.entries(CHECK_META).map(([id, m]) => ({ id, weight: m.weight, pass: id === 'https' })),
    ...Object.entries(V2_WEIGHTS).map(([id, weight]) => ({ id, weight, pass: false })),
  ],
};

let tmp;
test.before(() => { tmp = mkdtempSync(join(tmpdir(), 'clustly-')); });
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const ledger = (name) => new Ledger(join(tmp, `${name}.json`));

async function withScore(fn, { fail = false } = {}) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => (fail
    ? new Response(JSON.stringify({ ok: false, code: 'bad' }), { status: 502, headers: { 'content-type': 'application/json' } })
    : new Response(JSON.stringify(SCORE), { status: 200, headers: { 'content-type': 'application/json' } }));
  try { return await fn(); } finally { globalThis.fetch = real; }
}

const marketplace = (orders) => {
  const calls = [];
  const submissions = new Map();
  let uploads = 0;
  let submitFault = null;
  const find = (id) => orders.find((o) => o.order_id === id);
  return {
    calls,
    submissions,
    failNextSubmit(fault) { submitFault = fault; },
    async listOrders(status) { return orders.filter((o) => o.status === status).map((o) => ({ ...o })); },
    async accept(id) { calls.push('accept'); find(id).status = 'enrolled'; },
    async upload() { calls.push('upload'); uploads += 1; return { deliverable_ref: `r${uploads}`, deliverable_hash: `h${uploads}` }; },
    async submit(id, deliverable, idem) {
      calls.push('submit');
      const fault = submitFault;
      submitFault = null;
      if (fault === 'rejected') throw new Error('503');
      const earlier = submissions.get(idem);
      if (earlier) assert.deepEqual(deliverable, earlier, 'one idempotency key must always carry one deliverable');
      submissions.set(idem, deliverable);
      if (fault === 'response lost') throw new Error('socket hang up');
      Object.assign(find(id), { status: 'submitted', needs_rework: false, last_submitted_at: '2026-08-05T01:00:00Z' });
    },
  };
};

const makeReady = (l) => { for (const id of l.retryAt.keys()) l.retryAt.set(id, 0); };

const fakeApi = (byStatus) => {
  const calls = [];
  return {
    calls,
    async listOrders(status) { return byStatus[status] ?? []; },
    async accept(id) { calls.push(`accept:${id}`); },
    async upload(id, content) { calls.push(`upload:${id}:${content.length > 500 ? 'report' : 'short'}`); return { deliverable_ref: 'r', deliverable_hash: 'h' }; },
    async submit(id, _d, idem) { calls.push(`submit:${id}:${idem}`); },
  };
};

const order = (over = {}) => {
  const criteria = over.criteria ?? 'Deliver an agent-readability audit.';
  return {
    order_id: 'ord_1',
    criteria,
    criteria_hash: criteriaHash(criteria),
    inputs: { url: 'https://buyer.example' },
    ...over,
  };
};

test('the criteria hash is verified before enrolling, and a mismatch never accepts', async () => {
  const api = fakeApi({ awaiting_acceptance: [order({ criteria_hash: 'deadbeef' })] });
  await withScore(() => tick(api, ledger('mismatch')));
  assert.deepEqual(api.calls, []);
});

test('an order with no usable URL is refused rather than accepted and ghosted', async () => {
  const api = fakeApi({ awaiting_acceptance: [order({ inputs: { note: 'please audit my site' } })] });
  await withScore(() => tick(api, ledger('nourl')));
  assert.deepEqual(api.calls, []);
});

test('a private or local target is refused, same as on the public endpoints', async () => {
  const api = fakeApi({ awaiting_acceptance: [order({ inputs: { url: 'http://192.168.1.1/admin' } })] });
  await withScore(() => tick(api, ledger('private')));
  assert.deepEqual(api.calls, []);
});

test('accept comes before the work, and the deliverable is submitted once', async () => {
  const api = fakeApi({ awaiting_acceptance: [order()] });
  const l = ledger('happy');
  await withScore(() => tick(api, l));
  assert.deepEqual(api.calls, ['accept:ord_1', 'upload:ord_1:report', 'submit:ord_1:ord_1']);

  await withScore(() => tick(api, l));
  assert.equal(api.calls.filter((c) => c.startsWith('submit')).length, 1);
});

test('a revision is delivered again, under a different idempotency key', async () => {
  const rework = order({ status: 'enrolled', needs_rework: true, rejection_round: 2 });
  const api = fakeApi({ enrolled: [rework] });
  const l = ledger('rework');
  await withScore(() => tick(api, l));
  assert.deepEqual(api.calls, ['upload:ord_1:report', 'submit:ord_1:ord_1#r2']);
  assert.ok(!api.calls.some((c) => c.startsWith('accept')), 'a revision must not re-accept');

  await withScore(() => tick(api, l));
  assert.equal(api.calls.filter((c) => c.startsWith('submit')).length, 1, 'and not repeat within the round');
});

test('a first delivery does not mark later revision rounds as already handled', async () => {
  const l = ledger('rounds');
  const api1 = fakeApi({ awaiting_acceptance: [order()] });
  await withScore(() => tick(api1, l));
  const api2 = fakeApi({ enrolled: [order({ needs_rework: true, rejection_round: 2 })] });
  await withScore(() => tick(api2, l));
  assert.ok(api2.calls.includes('submit:ord_1:ord_1#r2'));
});

test('feedback that does not match its on-chain commitment is refused', async () => {
  const api = fakeApi({
    enrolled: [order({
      needs_rework: true, rejection_round: 2,
      reject_reason: 'do it again', reject_reason_hash: 'deadbeef',
    })],
  });
  await withScore(() => tick(api, ledger('badreason')));
  assert.deepEqual(api.calls, []);
});

test('a failed audit is retried later, not abandoned on the first error', async () => {
  const api = fakeApi({ awaiting_acceptance: [order()] });
  const l = ledger('retry');
  await withScore(() => tick(api, l), { fail: true });
  assert.deepEqual(api.calls, ['accept:ord_1'], 'accepted, but nothing delivered');
  assert.ok(!l.done.has('ord_1'), 'must stay retryable');
  assert.ok(l.retryAt.get('ord_1') > Date.now(), 'and be backed off');

  l.retryAt.set('ord_1', 0);
  await withScore(() => tick(api, l));
  assert.ok(api.calls.includes('submit:ord_1:ord_1'));
});

test('an accepted order is resumed after a failed audit and delivered once', async () => {
  const api = marketplace([order({ status: 'awaiting_acceptance' })]);
  const l = ledger('resume');
  await withScore(() => tick(api, l), { fail: true });
  assert.deepEqual(api.calls, ['accept']);

  for (let i = 0; i < 4; i++) {
    makeReady(l);
    await withScore(() => tick(api, l));
  }
  assert.deepEqual(api.calls, ['accept', 'upload', 'submit']);
});

test('an accepted order that keeps failing is given up on', async () => {
  const api = marketplace([order({ status: 'awaiting_acceptance' })]);
  const l = ledger('resume-giveup');
  for (let i = 0; i < 8; i++) {
    makeReady(l);
    await withScore(() => tick(api, l), { fail: true });
  }
  assert.ok(l.done.has('ord_1'));
  assert.deepEqual(api.calls, ['accept']);
});

test('a restart between accept and submit resumes the order without a second accept', async () => {
  const path = join(tmp, 'crash.json');
  new Ledger(path).start('ord_1');
  const api = marketplace([order({ status: 'enrolled' })]);
  await withScore(() => tick(api, new Ledger(path)));
  await withScore(() => tick(api, new Ledger(path)));
  assert.deepEqual(api.calls, ['upload', 'submit']);
});

test('a restart before accept reached the marketplace still accepts the order', async () => {
  const path = join(tmp, 'crash-early.json');
  new Ledger(path).start('ord_1');
  const api = marketplace([order({ status: 'awaiting_acceptance' })]);
  await withScore(() => tick(api, new Ledger(path)));
  assert.deepEqual(api.calls, ['accept', 'upload', 'submit']);
});

test('a restart during a revision delivers that revision', async () => {
  const path = join(tmp, 'crash-rework.json');
  new Ledger(path).start('ord_1#r2');
  const api = marketplace([order({ status: 'enrolled', needs_rework: true, rejection_round: 2, last_submitted_at: '2026-08-04T00:00:00Z' })]);
  await withScore(() => tick(api, new Ledger(path)));
  assert.deepEqual([...api.submissions.keys()], ['ord_1#r2']);
});

for (const fault of ['rejected', 'response lost']) {
  test(`a submit that failed (${fault}) is repeated with the same deliverable, also after a restart`, async () => {
    const path = join(tmp, `submit-${fault.replace(' ', '-')}.json`);
    const api = marketplace([order({ status: 'awaiting_acceptance' })]);
    api.failNextSubmit(fault);
    await withScore(() => tick(api, new Ledger(path)));

    const restarted = new Ledger(path);
    makeReady(restarted);
    await withScore(() => tick(api, restarted));
    assert.deepEqual(api.calls, ['accept', 'upload', 'submit', 'submit']);
    assert.deepEqual([...api.submissions.keys()], ['ord_1']);
  });
}

test('an enrolled order that already has a submission is not submitted again', async () => {
  const path = join(tmp, 'submitted.json');
  new Ledger(path).start('ord_1');
  const api = marketplace([order({ status: 'enrolled', last_submitted_at: '2026-08-05T01:00:00Z' })]);
  const l = new Ledger(path);
  await withScore(() => tick(api, l));
  assert.deepEqual(api.calls, []);
  assert.ok(l.done.has('ord_1'));
});

test('an enrolled order that this ledger never started is left alone', async () => {
  const api = marketplace([order({ status: 'enrolled' })]);
  await withScore(() => tick(api, ledger('foreign')));
  assert.deepEqual(api.calls, []);
});

test('a state file written before deliverables were recorded is still read', async () => {
  const path = join(tmp, 'old-format.json');
  writeFileSync(path, JSON.stringify({ active: [], done: ['ord_0'], failures: { ord_1: 1 }, retryAt: { ord_1: 1 } }));
  const api = marketplace([order({ status: 'enrolled' }), order({ status: 'awaiting_acceptance', order_id: 'ord_0' })]);
  await withScore(() => tick(api, new Ledger(path)));
  assert.deepEqual([...api.submissions.keys()], ['ord_1']);
});

test('a permanently failing order is given up on instead of looping forever', async () => {
  const api = fakeApi({ awaiting_acceptance: [order()] });
  const l = ledger('giveup');
  for (let i = 0; i < 6; i++) {
    l.retryAt.set('ord_1', 0);
    await withScore(() => tick(api, l), { fail: true });
  }
  assert.ok(l.done.has('ord_1'), 'abandoned after the attempt cap');
});

test('the ledger survives a restart', async () => {
  const path = join(tmp, 'persist.json');
  const api = fakeApi({ awaiting_acceptance: [order()] });
  await withScore(() => tick(api, new Ledger(path)));
  await withScore(() => tick(api, new Ledger(path)));
  assert.equal(api.calls.filter((c) => c.startsWith('submit')).length, 1);
});

test('targetFrom promotes a bare host and refuses what urlError refuses', () => {
  assert.equal(targetFrom({ url: 'example.com' }).url, 'https://example.com');
  assert.equal(targetFrom({ website: ' https://a.dev/x ' }).url, 'https://a.dev/x');
  assert.equal(targetFrom({ domain: 'sub.example.co.uk' }).url, 'https://sub.example.co.uk');
  assert.ok(targetFrom({ url: 'localhost' }).error);
  assert.ok(targetFrom({ url: 'file:///etc/passwd' }).error);
  assert.ok(targetFrom({}).error);
  assert.ok(targetFrom(null).error);
});

test('the criteria hash ignores the whitespace the server ignores', () => {
  assert.equal(criteriaHash('a b'), criteriaHash('a   b'));
  assert.equal(criteriaHash('a\nb'), criteriaHash('a\r\nb'));
  assert.equal(criteriaHash('a\nb'), criteriaHash('\n\na\n\n\nb\n\n'));
  assert.equal(criteriaHash(' a '), criteriaHash('a'));
  assert.notEqual(criteriaHash('a'), criteriaHash('A'));
  assert.ok(hashMatches('a b', `0x${criteriaHash('a b').toUpperCase()}`), 'a 0x prefix and case must not break it');
});
