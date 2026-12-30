import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { handleListingReport, reportedSlug, shapeTraffic } from '../worker/listing-report.js';
import { classifyPath, classifyUserAgent } from '../worker/classify.js';
import { appendReadings, historyJson, MAX_READINGS } from './score-history.mjs';
import { ownerReportPage } from './owner-report-page.mjs';

const BASE = 'https://index.example.com';
const listings = [{ slug: 'my-tool', name: 'My Tool', url: 'https://tool.example.com/?a=1&b=2', created: '2026-11-01' }];
const scores = { 'my-tool': { letter: 'C', score: 71, passed: 11, total: 20, check_set: 'v2', checked: '2026-12-21' } };
const history = { 'my-tool': [{ date: '2026-12-21', score: 71, letter: 'C', check_set: 'v2' }] };

const envWith = (traffic) => ({
  CF_ACCOUNT_ID: 'account',
  CF_ANALYTICS_TOKEN: 'token',
  PAYMENTS: { get: async () => JSON.stringify(traffic), put: async () => {} },
});

async function report(slug, { env = {}, health = {}, loadHistory = async () => history } = {}) {
  const url = new URL(`${BASE}/api/listing-report?slug=${encodeURIComponent(slug)}`);
  const response = await handleListingReport(url, env, { listings, scores, health, loadHistory, base: BASE });
  return { status: response.status, body: await response.json() };
}

test('a report joins score history, health and traffic', async () => {
  const { status, body } = await report('my-tool', {
    env: envWith({ 'my-tool': { browser: 3, ai_crawler: 2 } }), health: { 'my-tool': 2 },
  });
  assert.equal(status, 200);
  assert.equal(body.score.score, 71);
  assert.deepEqual(body.score_history, history['my-tool']);
  assert.equal(body.health.state, 'failing');
  assert.equal(body.health.consecutive_weekly_failures, 2);
  assert.equal(body.traffic.requests, 5);
  assert.match(body.traffic.note, /not people/);
  assert.equal(new URL(body.failed_checks).searchParams.get('url'), listings[0].url);
});

test('missing analytics or history does not break the report or invent a zero', async () => {
  const { status, body } = await report('my-tool', { loadHistory: async () => { throw new Error('down'); } });
  assert.equal(status, 200);
  assert.equal(body.traffic.available, false);
  assert.equal('requests' in body.traffic, false);
  assert.deepEqual(body.score_history, []);
  assert.equal(body.score_history_available, false);
});

test('a failed analytics cache reports traffic as unavailable', async () => {
  const env = { ...envWith({}), PAYMENTS: { get: async () => { throw new Error('KV down'); } } };
  assert.equal((await report('my-tool', { env })).body.traffic.available, false);
});

test('a failed analytics query is cached briefly', async (t) => {
  const stored = new Map();
  let queries = 0;
  t.mock.method(globalThis, 'fetch', async () => { queries += 1; return new Response('', { status: 429 }); });
  const env = { ...envWith({}), PAYMENTS: {
    get: async (key) => stored.get(key) ?? null,
    put: async (key, value, { expirationTtl }) => { assert.equal(expirationTtl, 300); stored.set(key, value); },
  } };
  for (let i = 0; i < 3; i += 1) assert.equal((await report('my-tool', { env })).body.traffic.available, false);
  assert.equal(queries, 1);
});

test('a missing slug and a malformed slug have different errors', async () => {
  assert.match((await report('')).body.error, /required/);
  assert.match((await report('My-Tool')).body.error, /malformed/);
});

test('state keyed by an inherited object name is handled as plain data', () => {
  const named = { constructor: scores['my-tool'] };
  assert.equal(appendReadings({}, named).constructor.length, 1);
  assert.deepEqual(shapeTraffic([{ slug: 'constructor', client_type: 'browser', requests: '3' }]).constructor, { browser: 3 });
});

test('workflow publication checks identify as our own traffic', async () => {
  for (const name of ['register', 'deploy']) {
    const workflow = await readFile(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
    const agent = workflow.match(/curl [^\n]*-A (\S+)[^\n]*"\$target"/)?.[1];
    assert.equal(classifyUserAgent(agent), 'own', name);
  }
});

test('unknown and malformed slugs are refused', async () => {
  assert.equal((await report('other-tool')).status, 404);
  assert.equal((await report("x' OR 1=1")).status, 400);
  assert.equal((await report('constructor')).status, 404);
});

test('only valid listing and report addresses record a slug', () => {
  const slugAt = (path) => reportedSlug(new URL(path, BASE));
  assert.equal(slugAt('/l/my-tool.html'), 'my-tool');
  assert.equal(slugAt('/l/my-tool'), 'my-tool');
  assert.equal(slugAt('/l/my-tool/'), 'my-tool');
  assert.equal(slugAt('/l/%6Dy-tool.html'), 'my-tool');
  assert.equal(slugAt('/l/%E0%A4%A'), '');
  assert.equal(slugAt('/owner-report.html?slug=my-tool'), 'my-tool');
  assert.equal(slugAt('/api/listing-report?slug=my-tool'), 'my-tool');
  assert.equal(slugAt('/badge.svg?slug=my-tool'), '');
  assert.equal(slugAt('/l/..%2Fsecret'), '');
  assert.equal(slugAt('/l/a/b.html'), '');
});

test('report traffic is kept apart from listing page traffic', () => {
  assert.equal(classifyPath('/owner-report.html'), 'owner_report');
  assert.equal(classifyPath('/owner-report.html', { fromReply: true }), 'owner_report_reply');
  assert.equal(classifyPath('/l/my-tool.html', { fromReply: true }), 'listing_page');
  assert.equal(classifyPath('/api/listing-report'), 'listing_report');
  assert.deepEqual(shapeTraffic([
    { slug: 'my-tool', client_type: 'browser', requests: '2' },
    { slug: 'my-tool', client_type: 'browser', requests: '3' },
  ]), { 'my-tool': { browser: 5 } });
});

test('a repeated score run does not duplicate a reading', () => {
  const once = appendReadings({}, scores);
  assert.deepEqual(appendReadings(once, scores), once);
  assert.deepEqual(JSON.parse(historyJson(once)), once);
});

test('history drops removed listings and stays bounded', () => {
  const long = { 'my-tool': Array.from({ length: MAX_READINGS + 5 }, (_, i) => ({ date: `2025-01-${String(i).padStart(3, '0')}` })), gone: [] };
  const next = appendReadings(long, scores);
  assert.deepEqual(Object.keys(next), ['my-tool']);
  assert.equal(next['my-tool'].length, MAX_READINGS);
  assert.equal(next['my-tool'].at(-1).date, '2026-12-21');
});

test('the published history ends with the published score', async () => {
  const load = async (name) => JSON.parse(await readFile(new URL(`../${name}`, import.meta.url), 'utf8'));
  const [published, current] = await Promise.all([load('score-history.json'), load('scores.json')]);
  assert.deepEqual(Object.keys(published).sort(), Object.keys(current).sort());
  for (const [slug, score] of Object.entries(current)) assert.equal(published[slug].at(-1).date, score.checked, slug);
});

test('the report page script is valid and writes no HTML from data', () => {
  const html = ownerReportPage({ base: BASE });
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script));
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|document\.write/);
  assert.match(html, /noindex/);
});
