import { readFileSync, writeFileSync, readdirSync, existsSync, appendFileSync, rmSync } from 'node:fs';
import { join, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate, reconstruct, normalizeUrl, MAX_LISTINGS_PER_USER, SLUG_RE, PAID_TIERS, DEFAULT_ORIGIN } from './validate.mjs';
import { verifyReceipt, tierPriceAtomic, TX_RE } from './x402-receipt.mjs';
import { resolveX402 } from './x402-config.mjs';
import { historyJson } from './score-history.mjs';
import { separateMcpDocs } from './mcp-endpoint.mjs';
import { offerIsOpen } from './offer-test.mjs';
import { submittedJson } from './submission-json.mjs';
import { NOT_VERIFIED, livenessError, pageCheck, requestUrl } from './url-check.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(readFileSync(join(ROOT, 'site.config.json'), 'utf8'));
const BASE = cfg.base.replace(/\/+$/, '');
const OWNER = cfg.repo.split('/')[0];

const body = process.env.ISSUE_BODY ?? '';
const user = (process.env.ISSUE_USER ?? '').trim();
const title = process.env.ISSUE_TITLE ?? '[register]';
const MODE = ['update', 'upgrade', 'remove'].find((mode) => title.toLowerCase().startsWith(`[${mode}]`)) ?? 'register';

const REMOVAL_HANDOFF = 'A removal that cannot be applied automatically goes to the repository owner, who honours removal requests for curated listings and catalog entries too. This issue stays open until they handle it.';

function reject(errors, code = 'invalid') {
  const payload = JSON.stringify({ ok: false, code, errors }, null, 2).replaceAll('```', "'''");
  const keepOpen = MODE === 'remove' && code !== 'internal';
  writeFileSync(join(ROOT, 'result.md'), [
    `## ${MODE[0].toUpperCase() + MODE.slice(1)} rejected`,
    '',
    '````json',
    payload,
    '````',
    '',
    keepOpen ? REMOVAL_HANDOFF : `Fix the errors and open a new \`[${MODE}]\` issue. Schema: ${BASE}/api/schema.json · protocol: ${BASE}/llms.txt`,
  ].join('\n') + '\n');
  if (keepOpen) output({ keep_open: 'true' });
  console.error(`rejected (${code}): ${errors.join(' | ')}`);
  process.exit(1);
}

function output(kv) {
  if (process.env.GITHUB_OUTPUT) {
    for (const [k, v] of Object.entries(kv)) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
  }
}

async function checkedPage(url) {
  if (process.env.SKIP_LIVENESS === '1') return undefined;
  const answer = await requestUrl(url, { userAgent: `ai-product-index-registry (+${BASE})` });
  const error = livenessError(answer);
  if (error) reject([`url liveness check failed: ${error} ${answer.status ? 'from' : 'fetching'} ${url}`], 'url_dead');
  return pageCheck(answer);
}

function literal(text) {
  return `\`${text.replaceAll('`', "'")}\``;
}

if (!user) reject(['internal: missing ISSUE_USER'], 'internal');
if (Buffer.byteLength(body, 'utf8') > 20 * 1024) reject(['issue body larger than 20 KB'], 'too_large');

const submission = submittedJson(body);
if (submission.missing) reject(['no JSON found in issue body'], 'no_json');
if (submission.error) reject([`invalid JSON: ${submission.error.message.slice(0, 200)}`], 'bad_json');
let obj = submission.value;

const listingDir = join(ROOT, 'listings');
const today = new Date().toISOString().slice(0, 10);

function loadListing(slug) {
  return JSON.parse(readFileSync(join(listingDir, `${slug}.json`), 'utf8'));
}
function assertOwnership(existing) {
  if (user !== existing.github_user && user !== OWNER) {
    reject([`only @${existing.github_user} (the original submitter) can modify listing "${existing.slug}"`], 'not_owner');
  }
}
function safeTarget(slug) {
  const target = resolve(listingDir, `${slug}.json`);
  if (!target.startsWith(resolve(listingDir) + sep)) reject(['internal: path escape blocked'], 'internal');
  return target;
}

const LEDGER = join(ROOT, 'payments.json');

function loadLedger() {
  if (!existsSync(LEDGER)) return {};
  try {
    return JSON.parse(readFileSync(LEDGER, 'utf8'));
  } catch {
    return {};
  }
}

async function verifyPayment(rail, receipt, tier) {
  const p = cfg.payments ?? {};

  if (rail === 'card') {
    return { ok: false, code: 'manual_reconciliation', error: `card payments are reconciled by hand — pay at ${p.stripe_payment_link || 'the published payment link'} and the tier is applied once the payment clears` };
  }
  if (rail !== 'x402') {
    return { ok: false, code: 'invalid', error: 'rail must be "x402" or "card"' };
  }

  const x = resolveX402(cfg);
  if (!x || !x.rpc_url) {
    return { ok: false, code: 'payments_not_enabled', error: `the x402 rail is not fully configured yet; watch ${BASE}/llms.txt` };
  }

  const price = tierPriceAtomic(x, tier);
  if (!price) {
    return { ok: false, code: 'payments_not_enabled', error: `no published price for tier "${tier}"` };
  }
  if (typeof receipt !== 'object' || receipt === null || Array.isArray(receipt)) {
    return { ok: false, code: 'invalid', error: 'receipt must be an object like {"transaction": "0x..."}' };
  }

  const tx = String(receipt.transaction ?? '').toLowerCase();
  if (!TX_RE.test(tx)) {
    return { ok: false, code: 'invalid', error: 'receipt.transaction must be a 32-byte hex transaction hash' };
  }
  const spent = loadLedger()[tx];
  if (spent) {
    return { ok: false, code: 'receipt_already_used', error: `transaction ${tx} was already redeemed for listing "${spent.slug}" on ${spent.date}` };
  }

  const res = await verifyReceipt(x.rpc_url, {
    transaction: tx,
    asset: x.asset,
    payTo: x.payTo,
    minAmount: price,
    minConfirmations: x.min_confirmations,
  });
  if (!res.ok) return res;
  return { ok: true, tx, payer: res.payer, value: res.value };
}

const SLUG_KEYED_STATE = ['scores.json', 'score-history.json', 'health.json', 'health-weeks.json'];

function forgetSlugState(slug) {
  for (const name of SLUG_KEYED_STATE) {
    const file = join(ROOT, name);
    if (!existsSync(file)) continue;
    const state = JSON.parse(readFileSync(file, 'utf8'));
    if (!Object.hasOwn(state, slug)) continue;
    delete state[slug];
    writeFileSync(file, name === 'score-history.json' ? historyJson(state) : JSON.stringify(state, null, 2) + '\n');
  }
}

function pointsToAnotherSite(before, after) {
  const site = (url) => new URL(url).hostname.replace(/^www\./, '').replace(/\.+$/, '');
  return site(before) !== site(after);
}

function movedMcpNotice({ listing, moved }) {
  if (!moved) return [];
  const outcome = listing.machine_endpoints.mcp_docs === moved
    ? 'so it is stored as `mcp_docs`'
    : 'so it is not stored. Your `mcp_docs` URL is kept';
  return ['', `The submitted \`mcp\` URL is a web page or file, not an MCP server, ${outcome}. If you have a server URL, send it as \`mcp\` in an \`[update]\` issue.`];
}

if (MODE === 'remove') {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) reject(['payload must be a JSON object like {"slug": "your-listing"}'], 'invalid');
  if (typeof obj.slug !== 'string' || !SLUG_RE.test(obj.slug)) reject(['slug: required, must match an existing listing'], 'invalid');
  const target = safeTarget(obj.slug);
  if (!existsSync(target)) reject([`no such listing: ${obj.slug}`], 'not_found');
  const existing = loadListing(obj.slug);
  assertOwnership(existing);
  rmSync(target);
  forgetSlugState(existing.slug);
  const html = `${BASE}/l/${existing.slug}.html`;
  writeFileSync(join(ROOT, 'result.md'), [
    '## Removed',
    '',
    `Your listing \`${existing.slug}\` (${literal(existing.name)}) is removed from the AI Product Index.`,
    '',
    `The listing page, listing JSON, registry index and search results drop it on the next deploy. Nothing republishes it automatically; only a new \`[register]\` issue can add it again.`,
    '',
    '````json',
    JSON.stringify({ ok: true, removed: existing.slug }, null, 2),
    '````',
  ].join('\n') + '\n');
  output({ slug: existing.slug, verb: 'Remove', url: html, expected_status: '404' });
  console.log(`removed: ${existing.slug}`);
  process.exit(0);
}

if (MODE === 'upgrade') {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) reject(['payload must be a JSON object'], 'invalid');
  if (typeof obj.slug !== 'string' || !SLUG_RE.test(obj.slug)) reject(['slug: required, must match an existing listing'], 'invalid');
  if (!PAID_TIERS.includes(obj.tier)) reject([`tier: must be one of ${PAID_TIERS.join(', ')}`], 'invalid');
  const target = safeTarget(obj.slug);
  if (!existsSync(target)) reject([`no such listing: ${obj.slug}`], 'not_found');
  const existing = loadListing(obj.slug);
  assertOwnership(existing);
  const pay = await verifyPayment(obj.rail, obj.receipt, obj.tier);
  if (!pay.ok) reject([pay.error], pay.code);
  existing.tier = obj.tier;
  existing.updated = today;
  writeFileSync(target, JSON.stringify(existing, null, 2) + '\n');
  const ledger = loadLedger();
  ledger[pay.tx] = { slug: existing.slug, tier: existing.tier, date: today, payer: pay.payer, value: pay.value };
  writeFileSync(LEDGER, JSON.stringify(ledger, null, 2) + '\n');
  writeFileSync(join(ROOT, 'result.md'), [
    '## Upgraded',
    '',
    `${literal(existing.name)} is now tier \`${existing.tier}\`.`,
    '',
    `- Listing page: ${BASE}/l/${existing.slug}.html`,
    `- Payment: \`${pay.tx}\` (${pay.value} atomic units)`,
  ].join('\n') + '\n');
  output({ slug: existing.slug, verb: 'Upgrade' });
  console.log(`upgraded: ${existing.slug} -> ${existing.tier}`);
  process.exit(0);
}

const res = validate(obj);
if (!res.ok) reject(res.errors);

const target = safeTarget(obj.slug);
let server;
let previousUrl = obj.url;

if (MODE === 'update') {
  if (!existsSync(target)) reject([`no such listing: ${obj.slug} — use [register] for new listings`], 'not_found');
  const existing = loadListing(obj.slug);
  assertOwnership(existing);
  previousUrl = existing.url;
  server = {
    created: existing.created,
    github_user: existing.github_user,
    tier: existing.tier,
    origin: existing.origin ?? DEFAULT_ORIGIN,
    updated: today,
  };
} else {
  if (existsSync(target)) reject([`slug already registered: ${obj.slug}`], 'duplicate');
  server = { created: today, github_user: user, origin: 'self-registered' };
}

const wanted = normalizeUrl(obj.url);
let mine = 0;
for (const f of readdirSync(listingDir).filter((n) => n.endsWith('.json'))) {
  const existing = JSON.parse(readFileSync(join(listingDir, f), 'utf8'));
  if (existing.slug === obj.slug && MODE === 'update') continue;
  if (normalizeUrl(existing.url) === wanted) reject([`url already registered under slug: ${existing.slug}`], 'duplicate');
  const origin = existing.origin ?? DEFAULT_ORIGIN;
  if (existing.github_user === user && origin === 'self-registered') mine += 1;
}
if (MODE === 'register' && mine >= MAX_LISTINGS_PER_USER) {
  reject([`account ${user} already has ${mine} listings (max ${MAX_LISTINGS_PER_USER})`], 'account_cap');
}

server.page_check = await checkedPage(obj.url);

const separated = await separateMcpDocs(obj, process.env.SKIP_LIVENESS === '1' ? null : fetch);
const listing = reconstruct(separated.listing, server);
writeFileSync(target, JSON.stringify(listing, null, 2) + '\n');
if (pointsToAnotherSite(previousUrl, listing.url)) forgetSlugState(listing.slug);

const html = `${BASE}/l/${listing.slug}.html`;
const json = `${BASE}/listings/${listing.slug}.json`;
writeFileSync(join(ROOT, 'result.md'), [
  MODE === 'update' ? '## Updated' : '## Registered',
  '',
  `${literal(listing.name)} is ${MODE === 'update' ? 'updated in' : 'now in'} the AI Product Index.`,
  '',
  `- Listing page: ${html}`,
  `- Listing JSON: ${json}`,
  `- Registry: ${BASE}/api/index.json`,
  `- Free report (score history, availability, page requests): ${BASE}/owner-report.html?slug=${listing.slug}&from=reply`,
  ...(MODE === 'register' && offerIsOpen(today)
    ? [`- Few visitors? We ask makers if they want a service that brings search clicks. It is not available yet: ${BASE}/search-pages.html`] : []),
  ...(listing.page_check === NOT_VERIFIED
    ? ['- Page check: not verified. Your site answers HTTP 403 to our automated check, so the listing says so and may have no grade. The listing stays, and the check runs again every week.'] : []),
  ...movedMcpNotice(separated),
  '',
  'Verified live in the AI Product Index.',
  '',
  '````json',
  JSON.stringify({ ok: true, slug: listing.slug, html, json }, null, 2),
  '````',
].join('\n') + '\n');
output({ slug: listing.slug, verb: MODE === 'update' ? 'Update' : 'Add', url: html });
console.log(`${MODE === 'update' ? 'updated' : 'accepted'}: ${listing.slug}`);
