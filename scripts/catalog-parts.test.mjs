import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitIntoParts, serializePart, writeCatalogParts, readCatalogEndpoints } from './catalog-parts.mjs';

const endpoint = (n) => ({ url: `https://example.com/${String(n).padStart(4, '0')}`, description: 'x'.repeat(50) });
const endpoints = Array.from({ length: 10 }, (_, n) => endpoint(n));
const entryBytes = Buffer.byteLength(JSON.stringify(endpoints[0])) + 2;

test('splitting keeps order, loses nothing and respects the byte budget', () => {
  const parts = splitIntoParts(endpoints, entryBytes * 3);
  assert.deepEqual(parts.map((part) => part.length), [3, 3, 3, 1]);
  assert.deepEqual(parts.flat(), endpoints);
});

test('an endpoint larger than the budget still gets its own part', () => {
  assert.deepEqual(splitIntoParts(endpoints.slice(0, 2), 1).map((part) => part.length), [1, 1]);
});

test('a serialized part is valid JSON with one endpoint per line', () => {
  const text = serializePart({ part: 1, of: 1 }, endpoints.slice(0, 2));
  assert.deepEqual(JSON.parse(text), { part: 1, of: 1, endpoints: endpoints.slice(0, 2) });
  assert.equal(text.split('\n').filter((line) => line.startsWith('{"url"')).length, 2);
});

test('writing parts produces a manifest and removes parts that are no longer needed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'catalog-parts-'));
  await writeFile(join(dir, 'catalog-9.json'), '{}');
  await writeFile(join(dir, 'index.json'), '{}');
  const manifest = writeCatalogParts(dir, {
    comment: 'mirror', source: 'test', sourceUrl: 'https://source.example', fetched: '2026-12-22',
    publicBase: 'https://index.example/api/x402', endpoints, budgetBytes: entryBytes * 4,
  });

  assert.equal(manifest.count, 10);
  assert.deepEqual(manifest.parts.map((part) => part.url), [1, 2, 3].map((n) => `https://index.example/api/x402/catalog-${n}.json`));
  assert.equal(manifest.parts[1].first, endpoints[4].url);
  assert.equal(manifest.parts[1].last, endpoints[7].url);
  assert.deepEqual((await readdir(dir)).sort(), ['catalog-1.json', 'catalog-2.json', 'catalog-3.json', 'catalog.json', 'index.json']);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8')), manifest);

  const parts = {};
  for (const n of [1, 2, 3]) parts[`catalog-${n}.json`] = JSON.parse(await readFile(join(dir, `catalog-${n}.json`), 'utf8'));
  assert.deepEqual(readCatalogEndpoints(manifest, (name) => parts[name]), endpoints);
  assert.equal(parts['catalog-3.json'].of, 3);
});

test('the x402 page offers every part as a download when the catalog is split', async () => {
  const { x402Page } = await import('./pages.mjs');
  const stats = { source: 'test', source_url: 'https://source.example', fetched: '2026-12-22', endpoints: 2, hosts: 1, price_usd: {}, top_hosts: [] };
  const parts = [1, 2].map((n) => ({ url: `https://index.example/api/x402/catalog-${n}.json`, count: 1 }));
  const split = x402Page({ base: 'https://index.example', stats, health: null, parts });
  assert.match(split, /manifest of 2 parts/);
  for (const part of parts) assert.ok(split.includes(`"contentUrl": "${part.url}"`), part.url);
  assert.ok(!split.includes('"contentUrl": "https://index.example/api/x402/catalog.json"'));

  const whole = x402Page({ base: 'https://index.example', stats, health: null });
  assert.ok(whole.includes('"contentUrl": "https://index.example/api/x402/catalog.json"'));
});
