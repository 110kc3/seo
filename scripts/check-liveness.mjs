import { readFileSync, writeFileSync, readdirSync, existsSync, rmSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { livenessError, pageCheck, requestUrl } from './url-check.mjs';
import { weekStart } from './week.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_STRIKES = 3;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export async function checkLiveness({ listings, previous = {}, previousWeeks = {}, base,
  fetchImpl = fetch, now = () => new Date(), timeoutMs = 10_000 }) {
  const week = weekStart(now());
  const priorWeek = new Date(`${week}T00:00:00Z`).getTime() - WEEK_MS;
  const health = {};
  const weeks = {};
  const failing = [];
  const delisted = [];
  const pageChecks = {};
  const userAgent = `ai-product-index-health-check (+${base})`;
  for (const listing of [...listings].sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)) {
    const answer = await requestUrl(listing.url, { userAgent, fetchImpl, timeoutMs });
    const err = livenessError(answer);
    if (err === null) {
      pageChecks[listing.slug] = pageCheck(answer);
      continue;
    }
    const last = previousWeeks[listing.slug];
    const count = previous[listing.slug];
    const known = last?.url === listing.url && Number.isInteger(count)
      && count > 0 && count < MAX_STRIKES;
    const strikes = known && last.week === week ? count
      : known && new Date(`${last.week}T00:00:00Z`).getTime() === priorWeek ? count + 1 : 1;
    if (strikes >= MAX_STRIKES) {
      delisted.push({ slug: listing.slug, url: listing.url, err });
    } else {
      health[listing.slug] = strikes;
      weeks[listing.slug] = { url: listing.url, week };
      failing.push({ slug: listing.slug, url: listing.url, err, strikes });
    }
  }
  return { health, weeks, failing, delisted, pageChecks };
}

export function listingsWithNewPageCheck(listings, pageChecks) {
  return listings
    .filter((listing) => Object.hasOwn(pageChecks, listing.slug) && listing.page_check !== pageChecks[listing.slug])
    .map((listing) => ({ ...listing, page_check: pageChecks[listing.slug] }));
}

async function main() {
  const cfg = JSON.parse(readFileSync(join(ROOT, 'site.config.json'), 'utf8'));
  const listingDir = join(ROOT, 'listings');
  const healthFile = join(ROOT, 'health.json');
  const weeksFile = join(ROOT, 'health-weeks.json');
  const oldHealth = existsSync(healthFile) ? JSON.parse(readFileSync(healthFile, 'utf8')) : {};
  const oldWeeks = existsSync(weeksFile) ? JSON.parse(readFileSync(weeksFile, 'utf8')) : {};
  const files = readdirSync(listingDir).filter((n) => n.endsWith('.json')).sort();
  const listings = files.map((f) => JSON.parse(readFileSync(join(listingDir, f), 'utf8')));
  const { health, weeks, failing, delisted, pageChecks } = await checkLiveness({
    listings, previous: oldHealth, previousWeeks: oldWeeks, base: cfg.base.replace(/\/+$/, ''),
  });
  const removed = new Set(delisted.map((listing) => listing.slug));
  for (let i = 0; i < files.length; i++) {
    if (removed.has(listings[i].slug)) rmSync(join(listingDir, files[i]));
  }
  const rechecked = listingsWithNewPageCheck(listings, pageChecks);
  for (const listing of rechecked) {
    writeFileSync(join(listingDir, `${listing.slug}.json`), JSON.stringify(listing, null, 2) + '\n');
  }
  writeFileSync(healthFile, JSON.stringify(health, null, 2) + '\n');
  writeFileSync(weeksFile, JSON.stringify(weeks, null, 2) + '\n');

  const changed = delisted.length > 0 || rechecked.length > 0
    || JSON.stringify(health) !== JSON.stringify(oldHealth)
    || JSON.stringify(weeks) !== JSON.stringify(oldWeeks);

  const reportFile = join(ROOT, 'health-report.md');
  if (failing.length || delisted.length) {
    const lines = ['## Liveness report', ''];
    if (delisted.length) {
      lines.push(`### Delisted (${MAX_STRIKES} consecutive weekly failures)`, '');
      for (const d of delisted) lines.push(`- \`${d.slug}\` — <${d.url}> (${d.err}). Re-register via \`[register]\` once the URL is live again.`);
      lines.push('');
    }
    if (failing.length) {
      lines.push('### Failing (will be delisted after 3 consecutive weekly failures)', '');
      for (const f of failing) lines.push(`- \`${f.slug}\` — <${f.url}> (${f.err}), strike ${f.strikes}/${MAX_STRIKES}`);
      lines.push('');
    }
    writeFileSync(reportFile, lines.join('\n') + '\n');
  } else {
    rmSync(reportFile, { force: true });
  }

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
    appendFileSync(process.env.GITHUB_OUTPUT, `report=${failing.length || delisted.length ? 'true' : 'false'}\n`);
  }
  console.log(`liveness: ${delisted.length} delisted, ${failing.length} failing, changed=${changed}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
