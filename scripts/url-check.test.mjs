import { test } from 'node:test';
import assert from 'node:assert/strict';
import { livenessError, pageCheck, pageError, requestUrl, siteRefusedAudit } from './url-check.mjs';

test('payment and robot walls are alive, other errors are not', () => {
  for (const status of [200, 204, 402, 403]) assert.equal(livenessError({ status }), null, status);
  for (const status of [400, 401, 404, 410, 429, 500, 502, 503]) assert.equal(livenessError({ status }), `HTTP ${status}`);
  assert.equal(livenessError({ error: 'ENOTFOUND' }), 'ENOTFOUND');
});

test('only 403 is marked, and scoring still sees that the page is closed', () => {
  assert.equal(pageCheck({ status: 403 }), 'not_verified');
  for (const answer of [{ status: 200 }, { status: 402 }, { error: 'ENOTFOUND' }]) assert.equal(pageCheck(answer), undefined);
  assert.equal(pageError({ status: 403 }), 'HTTP 403');
  assert.equal(siteRefusedAudit('HTTP 502 audit_failed: HTTP 403'), true);
  for (const reason of ['HTTP 403', 'HTTP 502 audit_failed: HTTP 404', 'HTTP 503 cloudflare error 1102']) assert.equal(siteRefusedAudit(reason), false);
});

test('a network failure and a timeout are reported by name', async () => {
  const refused = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  assert.deepEqual(await requestUrl('https://a.example', { userAgent: 'x', fetchImpl: refused }), { error: 'ECONNREFUSED' });
  const hanging = (_, { signal }) => new Promise((_resolve, fail) => signal.addEventListener('abort', () => fail(signal.reason)));
  assert.deepEqual(await requestUrl('https://a.example', { userAgent: 'x', fetchImpl: hanging, timeoutMs: 5 }), { error: 'AbortError' });
});
