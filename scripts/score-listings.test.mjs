import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refreshScores as refreshScoresWithDirectCheck, scoreSummary } from './score-listings.mjs';
import { handleScore, __testing as score } from '../worker/score.js';

const base = 'https://registry.example';
const refreshScores = (options) => refreshScoresWithDirectCheck({ siteError: async () => null, ...options });
const token = 'test-operations-token';
const now = () => new Date('2026-10-03T12:00:00Z');
const good = { ok: true, score: 100, max_score: 100, letter: 'A', passed: 20, total_checks: 20, check_set: 'v2' };
const listings = Array.from({ length: 110 }, (_, i) => ({ slug: `site-${String(i).padStart(3, '0')}`, url: `${base}/site/${i}` }));

function fixture() {
  const store = new Map();
  return { store, env: {
    DASHBOARD_TOKEN: token,
    PAYMENTS: { async get(k) { return store.get(k) ?? null; }, async put(k, v) { store.set(k, v); } },
    ASSETS: { async fetch(request) {
      assert.equal(request.headers.get('authorization'), null, 'operations bearer must not reach audited sites');
      assert.equal(request.headers.get('x-registry-score'), null);
      return new URL(request.url).pathname.startsWith('/site/')
        ? new Response('<html><body>Fixture</body></html>', { headers: { 'content-type': 'text/html' } })
        : new Response('Not found', { status: 404 });
    } },
  } };
}
const call = (env, target, headers = {}) => handleScore(new Request(`${base}/api/score?url=${encodeURIComponent(target)}`, {
  headers: { 'cf-connecting-ip': '192.0.2.1', ...headers },
}), env, { base }, null, listings);
const auth = { authorization: `Bearer ${token}`, 'x-registry-score': '1' };

test('110 uncached scheduled audits complete without spending the anonymous allowance', async (t) => {
  const original = globalThis.HTMLRewriter;
  globalThis.HTMLRewriter = class { on() { return this; } transform(r) { return r; } };
  t.after(() => { if (original === undefined) delete globalThis.HTMLRewriter; else globalThis.HTMLRewriter = original; });
  const { env, store } = fixture();
  const result = await refreshScores({ listings, base, token, now, fetchImpl: async (url, init) => {
    assert.equal(init.redirect, 'error');
    return handleScore(new Request(url, { ...init, headers: { ...init.headers, 'cf-connecting-ip': '192.0.2.1' } }), env, { base }, null, listings);
  } });
  assert.equal(result.complete, true, JSON.stringify(result.failures));
  assert.equal(result.refreshed, 110);
  assert.equal(Object.keys(result.scores).length, 110);
  assert.equal(result.scores['site-109'].checked, '2026-10-03');
  assert.equal([...store.keys()].filter(k => k.startsWith(score.RATE_PREFIX)).length, 0);

  for (let i = 0; i < 60; i++) assert.equal((await call(env, `${base}/site/public-${i}`)).status, 200);
  assert.equal((await call(env, `${base}/site/public-61`)).status, 429);
  assert.equal((await call(env, `${base}/site/public-62`, { authorization: `Bearer ${token}` })).status, 429);
  assert.equal((await call(env, `${base}/site/public-63`, { 'user-agent': 'ai-product-index-scorer' })).status, 429);
  assert.equal((await call(env, listings[0].url)).status, 200, 'public cache hits remain free');
});

test('maintenance auth is bearer-only and applies before cache or alias rewriting', async () => {
  const { env, store } = fixture();
  const target = listings[0].url;
  store.set(`${score.CACHE_PREFIX}v2:${target}`, JSON.stringify(good));
  for (const headers of [
    { 'x-registry-score': '1' },
    { ...auth, authorization: 'Bearer wrong' },
    { 'x-registry-score': '1', cookie: `aipi_dash=${token}` },
  ]) assert.equal((await call(env, target, headers)).status, 401);
  const queryToken = new Request(`${base}/api/score?url=${encodeURIComponent(target)}&token=${token}`, { headers: { 'x-registry-score': '1' } });
  assert.equal((await handleScore(queryToken, env, { base }, null, listings)).status, 401);
  assert.equal((await call({ ...env, DASHBOARD_TOKEN: undefined }, target, auth)).status, 401);
  assert.equal((await call(env, `${base}/unregistered`, auth)).status, 403);
  assert.equal((await call(env, 'https://outside.example/', auth)).status, 403);
  assert.equal((await call(env, 'https://127.0.0.1/', auth)).status, 400);
  assert.equal((await call(env, target, auth)).status, 200);
  const alias = new Request(`https://registry.example/api/score?url=${encodeURIComponent('https://alias.example/site/0')}`, { headers: auth });
  assert.equal((await handleScore(alias, env, { base, host_aliases: ['alias.example'] }, null, listings)).status, 403);
});

const noWait = async () => {};
const targetOf = (url) => new URL(url).searchParams.get('url');

test('partial refresh retains old dates, reports missing grades and continues after errors', async () => {
  const previous = { 'site-000': { letter: 'B', score: 80, checked: '2026-09-21' } };
  const persistentFailures = {
    [listings[0].url]: () => new Response('rate limited', { status: 429 }),
    [listings[1].url]: () => Response.json({ ...good, letter: 'wrong' }),
    [listings[2].url]: () => { throw new Error(`network failure ${token}`); },
  };
  const result = await refreshScores({ listings: listings.slice(0, 4), previous, base, token, now, sleep: noWait,
    fetchImpl: async (url) => (persistentFailures[targetOf(url)] ?? (() => Response.json(good)))() });
  assert.equal(result.complete, false);
  assert.equal(result.acceptable, false);
  assert.equal(result.unexplained, 3);
  assert.equal(result.refreshed, 1);
  assert.equal(result.retained, 1);
  assert.equal(result.missing, 2);
  assert.deepEqual(result.scores['site-000'], previous['site-000']);
  assert.equal(result.scores['site-003'].checked, '2026-10-03');
  assert.match(scoreSummary(result), /1\/4 refreshed \(0 on retry\); 1 previous grades retained; 2 without a grade/);
  assert.match(scoreSummary(result), /3 failure\(s\) where the site itself answers/);
  assert.doesNotMatch(scoreSummary(result), new RegExp(token));
});

test('transient failures are retried once after a pause and then count as refreshed', async () => {
  const attempts = new Map();
  const pauses = [];
  const result = await refreshScores({ listings: listings.slice(0, 3), base, token, now, retryDelayMs: 1234,
    sleep: async (ms) => { pauses.push(ms); },
    fetchImpl: async (url) => {
      const target = targetOf(url);
      attempts.set(target, (attempts.get(target) ?? 0) + 1);
      if (target === listings[1].url && attempts.get(target) === 1) {
        return Response.json({ ok: false, code: 'audit_failed' }, { status: 502 });
      }
      return Response.json(good);
    } });
  assert.deepEqual(pauses, [1234]);
  assert.equal(attempts.get(listings[1].url), 2);
  assert.equal(attempts.get(listings[0].url), 1);
  assert.equal(result.complete, true);
  assert.equal(result.acceptable, true);
  assert.equal(result.recovered, 1);
  assert.equal(result.refreshed, 3);
});

test('no pause is taken when the first pass succeeds', async () => {
  const result = await refreshScores({ listings: listings.slice(0, 2), base, token, now,
    sleep: () => assert.fail('must not pause'), fetchImpl: async () => Response.json(good) });
  assert.equal(result.complete, true);
});

test('failures of listings already failing liveness are reported but do not fail the run', async () => {
  const down = listings[0];
  const result = await refreshScores({ listings: listings.slice(0, 8), base, token, now, sleep: noWait,
    health: { [down.slug]: 2 },
    fetchImpl: async (url) => targetOf(url) === down.url
      ? Response.json({ ok: false, code: 'audit_failed' }, { status: 502 })
      : Response.json(good) });
  assert.equal(result.complete, false);
  assert.equal(result.explained, 1);
  assert.equal(result.unexplained, 0);
  assert.equal(result.acceptable, true);
  const summary = scoreSummary(result);
  assert.match(summary, /the run passes/);
  assert.match(summary, /site-000: HTTP 502 audit_failed \(no previous grade; also failing liveness\)/);
});

test('a site that is down when checked directly explains its scoring failure', async () => {
  const sample = listings.slice(0, 8);
  const checked = [];
  const result = await refreshScores({ listings: sample, base, token, now, sleep: noWait,
    siteError: async (url) => { checked.push(url); return 'HTTP 502'; },
    fetchImpl: async (url) => targetOf(url) === sample[0].url
      ? Response.json({ ok: false, code: 'audit_failed', error: 'could not fetch: HTTP 502' }, { status: 502 })
      : Response.json(good) });
  assert.deepEqual(checked, [sample[0].url]);
  assert.equal(result.unexplained, 0);
  assert.equal(result.acceptable, true);
  assert.match(scoreSummary(result), /site-000: .*the site also fails a direct check: HTTP 502/);
});

test('one unexplained failure fails the run even when others are explained', async () => {
  const result = await refreshScores({ listings: listings.slice(0, 8), base, token, now, sleep: noWait,
    health: { [listings[0].slug]: 1 },
    fetchImpl: async (url) => [listings[0].url, listings[1].url].includes(targetOf(url))
      ? new Response('', { status: 503 })
      : Response.json(good) });
  assert.equal(result.explained, 1);
  assert.equal(result.unexplained, 1);
  assert.equal(result.acceptable, false);
});

test('explained failures beyond a quarter of the registry still fail the run', async () => {
  const sample = listings.slice(0, 8);
  const down = sample.slice(0, 3);
  const result = await refreshScores({ listings: sample, base, token, now, sleep: noWait,
    health: Object.fromEntries(down.map((l) => [l.slug, 1])),
    fetchImpl: async (url) => down.some((l) => l.url === targetOf(url))
      ? new Response('', { status: 502 })
      : Response.json(good) });
  assert.equal(result.unexplained, 0);
  assert.equal(result.acceptable, false);
  assert.match(scoreSummary(result), /more than 25% of listings failed/);
});

test('missing credentials and unsafe service URLs fail before making requests', async () => {
  const fetchImpl = () => assert.fail('must not send a request');
  for (const options of [{ base, token: '' }, { base: 'http://registry.example', token }, { base: 'https://user:pass@registry.example', token }]) {
    await assert.rejects(refreshScores({ listings, fetchImpl, ...options }));
  }
});

test('CLI publishes partial scores and exits unsuccessfully unless liveness explains every failure', async (t) => {
  const { mkdtemp, cp, writeFile, readFile, mkdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const root = await mkdtemp(join(tmpdir(), 'registry-score-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'scripts'));
  await mkdir(join(root, 'listings'));
  await cp(new URL('../worker', import.meta.url), join(root, 'worker'), { recursive: true });
  await cp(new URL('../site.config.json', import.meta.url), join(root, 'site.config.json'));
  await cp(new URL('../package.json', import.meta.url), join(root, 'package.json'));
  await cp(new URL('./validate.mjs', import.meta.url), join(root, 'scripts/validate.mjs'));
  for (const name of ['survey.mjs', 'submission-json.mjs', 'url-check.mjs']) await cp(new URL(`./${name}`, import.meta.url), join(root, 'scripts', name));
  await cp(new URL('./score-history.mjs', import.meta.url), join(root, 'scripts/score-history.mjs'));
  await cp(new URL('./score-listings.mjs', import.meta.url), join(root, 'scripts/score-listings.mjs'));
  await writeFile(join(root, 'listings/old.json'), JSON.stringify(listings[0]));
  await writeFile(join(root, 'listings/new.json'), JSON.stringify(listings[1]));
  const old = { letter: 'B', score: 80, checked: '2026-09-21' };
  await writeFile(join(root, 'scores.json'), JSON.stringify({ 'site-000': old }));
  await writeFile(join(root, 'fetch.mjs'), `globalThis.fetch = async (url) => !new URL(url).pathname.startsWith('/api/') ? new Response('up') : new URL(url).searchParams.get('url').endsWith('/0') ? new Response('', {status: 502}) : Response.json(${JSON.stringify(good)});`);
  const env = { ...process.env, DASHBOARD_TOKEN: token, SCORE_RETRY_DELAY_MS: '0', GITHUB_OUTPUT: join(root, 'outputs'), GITHUB_STEP_SUMMARY: join(root, 'summary') };
  const result = spawnSync(process.execPath, ['--import', join(root, 'fetch.mjs'), join(root, 'scripts/score-listings.mjs')], { env, encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  const scores = JSON.parse(await readFile(join(root, 'scores.json'), 'utf8'));
  assert.deepEqual(scores['site-000'], old);
  assert.equal(scores['site-001']?.score, 100, result.stdout + result.stderr);
  const history = JSON.parse(await readFile(join(root, 'score-history.json'), 'utf8'));
  assert.deepEqual(history['site-000'].map((reading) => reading.date), ['2026-09-21']);
  assert.equal(history['site-001'].at(-1).score, 100);
  assert.match(await readFile(env.GITHUB_OUTPUT, 'utf8'), /complete=false\nacceptable=false/);
  assert.match(await readFile(env.GITHUB_STEP_SUMMARY, 'utf8'), /1\/2 refreshed \(0 on retry\); 1 previous grades retained/);
  await writeFile(join(root, 'health.json'), JSON.stringify({ 'site-000': 1 }));
  for (const listing of listings.slice(2, 5)) await writeFile(join(root, `listings/${listing.slug}.json`), JSON.stringify(listing));
  const explained = spawnSync(process.execPath, ['--import', join(root, 'fetch.mjs'), join(root, 'scripts/score-listings.mjs')], { env, encoding: 'utf8' });
  assert.equal(explained.status, 0, explained.stdout + explained.stderr);
  assert.match(await readFile(env.GITHUB_OUTPUT, 'utf8'), /complete=false\nacceptable=true/);
  assert.match(explained.stdout, /also failing liveness/);
  const before = await readFile(join(root, 'scores.json'), 'utf8');
  const missing = spawnSync(process.execPath, [join(root, 'scripts/score-listings.mjs')], { env: { ...env, DASHBOARD_TOKEN: '' }, encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.equal(await readFile(join(root, 'scores.json'), 'utf8'), before);
});

test('a failure names the platform error or the reason the audited site gave', async () => {
  const responses = [
    () => new Response('error code: 1102', { status: 503 }),
    () => new Response('<h1>Error <span class="cf-error-code">1102</span></h1>', { status: 503 }),
    () => Response.json({ ok: false, code: 'audit_failed', error: `could not fetch ${listings[2].url}: HTTP 429` }, { status: 502 }),
    () => new Response('<h1>Service Unavailable</h1>', { status: 503 }),
  ];
  const sample = listings.slice(0, responses.length);
  const result = await refreshScores({ listings: sample, base, token, now, sleep: noWait,
    fetchImpl: async (url) => responses[sample.findIndex((l) => l.url === targetOf(url))]() });
  assert.deepEqual(result.failures.map((f) => f.reason), [
    'HTTP 503 cloudflare error 1102',
    'HTTP 503 cloudflare error 1102',
    'HTTP 502 audit_failed: HTTP 429',
    'HTTP 503',
  ]);
  assert.equal(result.acceptable, false);
});

test('a registered URL is found without parsing every listing URL', async (t) => {
  const { env, store } = fixture();
  const target = listings.at(-1).url;
  store.set(`${score.CACHE_PREFIX}v2:${target}`, JSON.stringify(good));
  const OriginalURL = globalThis.URL;
  let parsed = 0;
  globalThis.URL = class extends OriginalURL { constructor(...args) { super(...args); parsed++; } };
  t.after(() => { globalThis.URL = OriginalURL; });
  assert.equal((await call(env, target, auth)).status, 200);
  assert.ok(parsed < 10, `${parsed} URLs parsed for ${listings.length} listings`);
});

test('a site that refuses the audit is explained without a second request', async () => {
  const sample = listings.slice(0, 8);
  const result = await refreshScores({ listings: sample, base, token, now, sleep: noWait,
    siteError: async () => assert.fail('no direct check is needed'),
    fetchImpl: async (url) => targetOf(url) === sample[0].url
      ? Response.json({ ok: false, code: 'audit_failed', error: 'could not fetch: HTTP 403' }, { status: 502 })
      : Response.json(good) });
  assert.equal(result.acceptable, true);
  assert.match(scoreSummary(result), /site-000: .*refuses automated checks or asks for payment/);
});
