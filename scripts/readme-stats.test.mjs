import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import {
  registryGrowth, registryStatsMarkdown, replaceStatsBlock, STATS_START, STATS_END,
} from './readme-stats.mjs';

const listing = (created, origin) => ({ created, origin });

test('growth counts hand-added and self-registered listings per month and fills empty months', () => {
  const growth = registryGrowth([
    listing('2026-07-03', 'seed'),
    listing('2026-08-10', 'curated'),
    listing('2026-08-11', 'self-registered'),
    listing('2026-10-01', 'self-registered'),
    listing('2026-10-02', undefined),
  ]);
  assert.deepEqual(growth.months, [
    { month: '2026-07', handAdded: 1, selfRegistered: 0, total: 1 },
    { month: '2026-08', handAdded: 1, selfRegistered: 1, total: 3 },
    { month: '2026-09', handAdded: 0, selfRegistered: 0, total: 3 },
    { month: '2026-10', handAdded: 0, selfRegistered: 2, total: 5 },
  ]);
  assert.equal(growth.latest, '2026-10-02');
  assert.equal(growth.handAdded, 2);
  assert.equal(growth.selfRegistered, 3);
});

test('growth crosses a year boundary', () => {
  const growth = registryGrowth([listing('2026-12-31', 'self-registered'), listing('2027-02-01', 'self-registered')]);
  assert.deepEqual(growth.months.map((row) => row.month), ['2026-12', '2027-01', '2027-02']);
});

test('markdown renders one table row per month matching the growth rows', () => {
  const block = registryStatsMarkdown([listing('2026-08-10', 'curated'), listing('2026-09-11', 'self-registered')]);
  assert.ok(block.startsWith(STATS_START) && block.endsWith(STATS_END));
  assert.match(block, /\| Aug 2026 \| 0 \| 1 \| 1 \|/);
  assert.match(block, /\| Sep 2026 \| 1 \| 0 \| 2 \|/);
  assert.doesNotMatch(block, /mermaid/);
  assert.match(block, /1 of 2 listings were submitted through the registration issue workflow/);
  assert.match(block, /seed and curated listings, Aug 2026\)/);
});

test('replacing the block keeps surrounding text and is idempotent', () => {
  const readme = `# Title\n\n${STATS_START}\nold\n${STATS_END}\n\n## Next\n`;
  const block = registryStatsMarkdown([listing('2026-09-11', 'self-registered')]);
  const once = replaceStatsBlock(readme, block);
  assert.ok(once.startsWith('# Title\n\n') && once.endsWith('\n\n## Next\n'));
  assert.equal(replaceStatsBlock(once, block), once);
});

test('missing markers fail the build instead of silently skipping the README', () => {
  assert.throws(() => replaceStatsBlock('# Title\n', 'block'), /registry-stats markers/);
});

test('committed README chart matches the committed listings', async () => {
  const dir = new URL('../listings/', import.meta.url);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.json'));
  const listings = await Promise.all(files.map(async (f) => JSON.parse(await readFile(new URL(f, dir), 'utf8'))));
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes(registryStatsMarkdown(listings)));
});
