import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import worker from '../worker/index.js';
import { classifyPath } from '../worker/classify.js';
import { ACCOUNT_LIMIT, OFFER_UNTIL, REQUEST_PREFIX, offerIsOpen, tallyOffer } from './offer-test.mjs';
import { searchPagesPage } from './search-pages-page.mjs';

const BASE = 'https://index.percall.dev';
const issue = (login, title, over = {}) => ({ title, user: { login }, state_reason: 'completed', created_at: '2027-01-02T10:00:00Z', ...over });

test('the offer closes after its last day', () => {
  assert.equal(offerIsOpen(OFFER_UNTIL), true);
  assert.equal(offerIsOpen('2027-01-21'), false);
});

test('requests count once per account, only for accounts that saw the offer', () => {
  const result = tallyOffer([
    issue('a', '[register] A'), issue('a', '[register] A2'), issue('b', '[register] B'),
    issue('c', '[register] C', { state_reason: 'not_planned' }), issue('late', '[register] L', { created_at: '2027-01-21T00:00:00Z' }),
    issue('a', `${REQUEST_PREFIX} A`), issue('a', `${REQUEST_PREFIX} A`), issue('stranger', `${REQUEST_PREFIX} S`),
    issue('owner', '[register] O'), issue('owner', `${REQUEST_PREFIX} O`),
  ], 'owner');
  assert.deepEqual(result, { offered: 2, requests: 1, otherRequests: 1 });
});

test('only the first accounts belong to the test group', () => {
  const many = Array.from({ length: ACCOUNT_LIMIT + 5 }, (_, n) => issue(`u${n}`, '[register] X', { created_at: `2027-01-02T10:00:00.${String(n).padStart(3, '0')}Z` }));
  const last = issue(`u${ACCOUNT_LIMIT + 4}`, `${REQUEST_PREFIX} X`);
  assert.deepEqual(tallyOffer([...many, last], 'owner'), { offered: ACCOUNT_LIMIT, requests: 0, otherRequests: 1 });
});

test('only a deliberate POST counts as deposit interest', async () => {
  const points = [];
  const env = { ANALYTICS: { writeDataPoint: ({ blobs }) => points.push(blobs[0]) } };
  const send = (method) => worker.fetch(new Request(`${BASE}/api/deposit-interest`, { method }), env, { waitUntil() {} });
  const counted = await send('POST');
  assert.equal(counted.status, 200);
  assert.deepEqual(await counted.json(), { ok: true, charged: false });
  assert.equal((await send('GET')).status, 405);
  assert.deepEqual(points, ['deposit_interest', 'api']);
  assert.equal(classifyPath('/search-pages.html'), 'search_pages');
});

test('the page says that nothing is sold yet and stays out of search engines', async () => {
  const html = searchPagesPage({ base: BASE, repo: '110kc3/seo' });
  assert.match(html, /This service is not available yet/);
  assert.match(html, /No payment is taken on this page/);
  assert.match(html, /noindex/);
  const template = await readFile(new URL('../.github/ISSUE_TEMPLATE/demand-check.yml', import.meta.url), 'utf8');
  assert.ok(template.includes(`title: "${REQUEST_PREFIX} "`));
  const sitemap = await readFile(new URL('../sitemap.xml', import.meta.url), 'utf8');
  assert.equal(sitemap.includes('search-pages'), false);
});

test('issue lines from every page are read', async () => {
  const { parseIssueLines } = await import('./repo-issues.mjs');
  assert.deepEqual(parseIssueLines('{"number":1,"body":"a\\nb"}\n{"number":2}\n'), [{ number: 1, body: 'a\nb' }, { number: 2 }]);
});
