import { readFileSync, writeFileSync, readdirSync, appendFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appendReadings, historyJson } from './score-history.mjs';
import { letterGrade, CHECK_SETS } from '../worker/audit.js';
import { pageError, requestUrl, siteRefusedAudit } from './url-check.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_RETRY_DELAY_MS = 30_000;
const MAX_EXPLAINED_FAILURE_SHARE = 0.25;
const DIRECT_CHECK_TIMEOUT_MS = 10_000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assertSafeService(base, token) {
  if (!token) throw new Error('DASHBOARD_TOKEN is required for registry scoring');
  const endpoint = new URL('/api/score', base);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) {
    throw new Error('registry scoring requires an HTTPS service URL without credentials');
  }
  return endpoint;
}

function isValidScore(body) {
  return Number.isInteger(body.score) && body.score >= 0 && body.score <= 100
    && body.max_score === 100 && body.letter === letterGrade(body.score)
    && Number.isInteger(body.passed) && Number.isInteger(body.total_checks)
    && body.total_checks > 0 && body.passed >= 0 && body.passed <= body.total_checks
    && CHECK_SETS.includes(body.check_set);
}

function platformErrorCode(text) {
  const code = text.match(/(?:error code:\s*|cf-error-code">\s*|\berror\s+)(1\d{3})\b/i)?.[1];
  return code ? ` cloudflare error ${code}` : '';
}

function targetFailure({ code, error }) {
  if (code !== 'audit_failed' || typeof error !== 'string') return '';
  return `: ${error.split(': ').at(-1).slice(0, 60)}`;
}

async function failureDetail(resp) {
  const text = await resp.text().catch(() => '');
  try {
    const body = JSON.parse(text);
    return typeof body?.code === 'string' ? ` ${body.code.slice(0, 40)}${targetFailure(body)}` : '';
  } catch {
    return platformErrorCode(text);
  }
}

async function scoreListing({ listing, endpoint, base, token, fetchImpl, now }) {
  const url = new URL(endpoint);
  url.searchParams.set('url', listing.url);
  const ctl = new AbortController();
  const timeout = setTimeout(() => ctl.abort(), 90_000);
  try {
    const resp = await fetchImpl(url.href, {
      signal: ctl.signal,
      redirect: 'error',
      headers: {
        accept: 'application/json', authorization: `Bearer ${token}`,
        'x-registry-score': '1', 'user-agent': `ai-product-index-scorer (+${base})`,
      },
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}${await failureDetail(resp)}`);
    const body = await resp.json();
    if (!body.ok) throw new Error('audit did not succeed');
    if (!isValidScore(body)) throw new Error('invalid score response');
    return { score: {
      letter: body.letter, score: body.score, passed: body.passed,
      total: body.total_checks, check_set: body.check_set,
      checked: now().toISOString().slice(0, 10),
    } };
  } catch (e) {
    const reason = e.name === 'AbortError' ? 'timeout' : String(e.message ?? e.name).replaceAll(token, '[redacted]').slice(0, 160);
    return { reason };
  } finally { clearTimeout(timeout); }
}

function sortedBySlug(listings) {
  return [...listings].sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
}

export async function refreshScores({ listings, previous = {}, health = {}, base, token, fetchImpl = fetch,
  now = () => new Date(), retryDelayMs = DEFAULT_RETRY_DELAY_MS, sleep = wait,
  siteError = async (url) => pageError(await requestUrl(url, {
    userAgent: `ai-product-index-health-check (+${base})`, timeoutMs: DIRECT_CHECK_TIMEOUT_MS,
  })) }) {
  const endpoint = assertSafeService(base, token);
  const attempt = (listing) => scoreListing({ listing, endpoint, base, token, fetchImpl, now });
  const scores = {};
  const firstPassFailures = [];
  for (const listing of sortedBySlug(listings)) {
    const outcome = await attempt(listing);
    if (outcome.score) scores[listing.slug] = outcome.score;
    else firstPassFailures.push(listing);
  }
  if (firstPassFailures.length) await sleep(retryDelayMs);
  const failures = [];
  let recovered = 0;
  for (const listing of firstPassFailures) {
    const outcome = await attempt(listing);
    if (outcome.score) {
      scores[listing.slug] = outcome.score;
      recovered++;
      continue;
    }
    const kept = previous[listing.slug];
    if (kept) scores[listing.slug] = kept;
    const livenessFailing = (health[listing.slug] ?? 0) > 0;
    const refused = siteRefusedAudit(outcome.reason);
    failures.push({
      slug: listing.slug, reason: outcome.reason, retained: Boolean(kept), livenessFailing, refused,
      directError: livenessFailing || refused ? null : await siteError(listing.url),
    });
  }
  const retained = failures.filter((f) => f.retained).length;
  const explained = failures.filter((f) => f.livenessFailing || f.refused || f.directError).length;
  const unexplained = failures.length - explained;
  const tooManyExplained = explained > listings.length * MAX_EXPLAINED_FAILURE_SHARE;
  return {
    scores, failures, attempted: listings.length,
    refreshed: listings.length - failures.length, recovered, retained,
    missing: failures.length - retained, explained, unexplained,
    complete: failures.length === 0,
    acceptable: unexplained === 0 && !tooManyExplained,
  };
}

function failureLine(failure) {
  const grade = failure.retained ? 'kept previous date and grade' : 'no previous grade';
  const cause = failure.livenessFailing ? '; also failing liveness'
    : failure.refused ? '; the site refuses automated checks or asks for payment'
    : failure.directError ? `; the site also fails a direct check: ${failure.directError}` : '';
  return `- ${failure.slug}: ${failure.reason} (${grade}${cause})`;
}

function verdict(result) {
  if (result.complete) return 'Complete.\n';
  const heading = result.acceptable
    ? 'INCOMPLETE — every remaining failure is a site that is down or refuses our check; the run passes.'
    : result.unexplained
      ? `INCOMPLETE — ${result.unexplained} failure(s) where the site itself answers; successful updates are kept, but the run must fail.`
      : `INCOMPLETE — more than ${MAX_EXPLAINED_FAILURE_SHARE * 100}% of listings failed; successful updates are kept, but the run must fail.`;
  return `${heading}\n\n${result.failures.map(failureLine).join('\n')}\n`;
}

export function scoreSummary(result) {
  return `## Registry score refresh\n\n`
    + `${result.refreshed}/${result.attempted} refreshed (${result.recovered} on retry); `
    + `${result.retained} previous grades retained; ${result.missing} without a grade.\n\n`
    + verdict(result);
}

function readJson(path, fallback) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback;
}

function retryDelayFromEnv() {
  const configured = Number(process.env.SCORE_RETRY_DELAY_MS);
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_RETRY_DELAY_MS;
}

async function main() {
  const cfg = JSON.parse(readFileSync(join(ROOT, 'site.config.json'), 'utf8'));
  const path = join(ROOT, 'scores.json');
  const previous = readJson(path, {});
  const health = readJson(join(ROOT, 'health.json'), {});
  const listings = readdirSync(join(ROOT, 'listings')).filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(ROOT, 'listings', f), 'utf8')));
  const result = await refreshScores({
    listings, previous, health, base: cfg.base, token: process.env.DASHBOARD_TOKEN, retryDelayMs: retryDelayFromEnv(),
  });
  const historyPath = join(ROOT, 'score-history.json');
  const history = historyJson(appendReadings(readJson(historyPath, {}), result.scores));
  writeFileSync(path, JSON.stringify(result.scores, null, 2) + '\n');
  writeFileSync(historyPath, history);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,
    `changed=${JSON.stringify(previous) !== JSON.stringify(result.scores)}\ncomplete=${result.complete}\nacceptable=${result.acceptable}\n`);
  const summary = scoreSummary(result);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
  if (!result.acceptable) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    const message = `Registry scoring could not start: ${e.message}\n`;
    console.error(message);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, message);
    process.exitCode = 1;
  });
}
