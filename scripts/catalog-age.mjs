import { appendFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_AGE_DAYS = 13;

export function staleCatalogs(catalogs, now) {
  return catalogs
    .map(({ name, fetched }) => ({ name, fetched, days: Math.floor((now - new Date(`${fetched}T00:00:00Z`)) / DAY_MS) }))
    .filter(({ days }) => !(days <= MAX_AGE_DAYS));
}

function main() {
  const catalogs = ['x402', 'mcp'].map((name) => ({
    name, fetched: JSON.parse(readFileSync(join(ROOT, 'api', name, 'stats.json'), 'utf8')).fetched,
  }));
  const stale = staleCatalogs(catalogs, new Date());
  for (const { name, fetched, days } of stale) {
    const message = `The ${name} catalog was last refreshed on ${fetched} (${days} days ago). Read the log of its refresh step.`;
    console.error(`::error::${message}`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
  }
  if (stale.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
