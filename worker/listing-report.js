import { SLUG_RE } from '../scripts/validate.mjs';

export const TRAFFIC_SINCE = '2026-12-24';
const CACHE_KEY = 'stats:listings:v1:30d';
const CACHE_TTL_SECONDS = 3600;
const FAILURE_TTL_SECONDS = 300;
const SLUG_FORMAT = '3-64 lowercase letters, digits or hyphens, starting and ending with a letter or digit';
const SQL = `
SELECT blob8 AS slug, blob2 AS client_type, SUM(_sample_interval) AS requests
FROM ai_product_index_requests
WHERE timestamp > NOW() - INTERVAL '30' DAY
  AND blob1 = 'listing_page' AND blob3 = 'GET' AND blob8 != '' AND blob2 != 'own'
GROUP BY slug, client_type
ORDER BY requests DESC
LIMIT 10000
`;

const TRAFFIC_NOTE = 'Requests for the listing page, not people. The client type comes from the self-reported user-agent. Most requests with a browser user-agent are automated.';

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body, null, 2) + '\n', {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': status === 200 ? 'public, max-age=300' : 'no-store',
    ...headers,
  },
});

function decodedPath(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

export function reportedSlug(url) {
  const onListingPage = decodedPath(url.pathname).match(/^\/l\/([^/]+?)(?:\.html)?\/?$/)?.[1];
  const onReport = /^\/(owner-report(\.html)?|api\/listing-report)$/.test(url.pathname)
    ? url.searchParams.get('slug') : null;
  const slug = onListingPage ?? onReport ?? '';
  return SLUG_RE.test(slug) ? slug : '';
}

export function shapeTraffic(rows) {
  const bySlug = {};
  for (const row of rows) {
    if (!Object.hasOwn(bySlug, row.slug)) bySlug[row.slug] = {};
    const clients = bySlug[row.slug];
    clients[row.client_type] = (clients[row.client_type] ?? 0) + (Number(row.requests) || 0);
  }
  return bySlug;
}

async function queryTraffic(env) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, 'content-type': 'text/plain' },
    body: SQL,
  });
  if (!response.ok) throw new Error(`analytics API HTTP ${response.status}`);
  const { data } = await response.json();
  return shapeTraffic(Array.isArray(data) ? data : []);
}

async function cacheTraffic(env, traffic, expirationTtl) {
  await env.PAYMENTS.put(CACHE_KEY, JSON.stringify(traffic), { expirationTtl }).catch(() => {});
}

async function queryAndCacheTraffic(env) {
  try {
    const traffic = await queryTraffic(env);
    await cacheTraffic(env, traffic, CACHE_TTL_SECONDS);
    return traffic;
  } catch {
    await cacheTraffic(env, null, FAILURE_TTL_SECONDS);
    return null;
  }
}

async function loadTraffic(env) {
  if (!env.CF_ACCOUNT_ID || !env.CF_ANALYTICS_TOKEN) return null;
  try {
    const cached = await env.PAYMENTS.get(CACHE_KEY);
    return cached ? JSON.parse(cached) : await queryAndCacheTraffic(env);
  } catch {
    return null;
  }
}

function trafficSection(traffic, slug) {
  const section = { window: '30d', recorded_since: TRAFFIC_SINCE, note: TRAFFIC_NOTE };
  if (!traffic) return { ...section, available: false };
  const byClient = Object.hasOwn(traffic, slug) ? traffic[slug] : {};
  return {
    ...section,
    available: true,
    requests: Object.values(byClient).reduce((sum, count) => sum + count, 0),
    by_client_type: byClient,
  };
}

function healthSection(health, slug, pageCheck) {
  const misses = Object.hasOwn(health, slug) ? health[slug] : 0;
  return {
    state: misses ? 'failing' : 'no_recorded_failure',
    consecutive_weekly_failures: misses,
    delisted_at: 3,
    page_check: pageCheck ?? null,
  };
}

function slugError(slug) {
  if (!slug) return 'slug: required, e.g. ?slug=your-listing';
  return SLUG_RE.test(slug) ? null : `slug: malformed; use ${SLUG_FORMAT}`;
}

export function refuseReportMethod() {
  return json({ ok: false, code: 'method_not_allowed', error: 'use GET' }, 405, { allow: 'GET, HEAD' });
}

export async function handleListingReport(url, env, { listings, scores, health, loadHistory, base }) {
  const slug = url.searchParams.get('slug') ?? '';
  const invalid = slugError(slug);
  if (invalid) return json({ ok: false, code: 'invalid', error: invalid }, 400);
  const listing = listings.find((candidate) => candidate.slug === slug);
  if (!listing) return json({ ok: false, code: 'not_found', error: 'no such listing' }, 404);
  const [history, traffic] = await Promise.all([loadHistory().catch(() => null), loadTraffic(env)]);
  return json({
    ok: true,
    slug,
    name: listing.name,
    url: listing.url,
    listed: listing.created,
    listing_page: `${base}/l/${slug}.html`,
    score: Object.hasOwn(scores, slug) ? scores[slug] : null,
    score_history_available: history !== null,
    score_history: history && Object.hasOwn(history, slug) ? history[slug] : [],
    failed_checks: `${base}/api/score?url=${encodeURIComponent(listing.url)}`,
    remedies: `${base}/checks/`,
    health: healthSection(health, slug, listing.page_check),
    traffic: trafficSection(traffic, slug),
  });
}
