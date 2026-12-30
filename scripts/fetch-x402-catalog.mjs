
import { writeFileSync, mkdirSync, statSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { writeCatalogParts } from './catalog-parts.mjs';
import { MAX_ASSET_BYTES } from './asset-sizes.mjs';
import { serializeSearchIndex } from '../worker/catalog-text.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = JSON.parse(readFileSync(join(ROOT, 'site.config.json'), 'utf8')).base.replace(/\/+$/, '');
const DISCOVERY = 'https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources';
const PAGE = 1000;
const MAX_PAGES = 200;
const MIN_CATALOG_SHARE = 0.9;

const CHAINS = {
  'eip155:8453': 'base',
  'eip155:84532': 'base-sepolia',
  'eip155:137': 'polygon',
  'eip155:42161': 'arbitrum',
  'eip155:10': 'optimism',
  'eip155:1': 'ethereum',
  'eip155:196': 'x-layer',
  'eip155:480': 'worldchain',
  'eip155:4801': 'worldchain-sepolia',
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': 'solana',
  'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1': 'solana-devnet',
  'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=': 'algorand',
  base: 'base',
  'base-sepolia': 'base-sepolia',
  solana: 'solana',
  'solana-devnet': 'solana-devnet',
};

const ASSETS = {
  '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': { symbol: 'USDC', decimals: 6 },
  '0x036cbd53842c5426634e7929541ec2318f3dcf7e': { symbol: 'USDC', decimals: 6 },
  '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359': { symbol: 'USDC', decimals: 6 },
  '0xaf88d065e77c8cc2239327c5edb3a432268e5831': { symbol: 'USDC', decimals: 6 },
  epjfwdd5aufqssqem2qn1xzybapc8g4weggkzwytdt1v: { symbol: 'USDC', decimals: 6 },
};

async function page(offset) {
  const resp = await fetch(`${DISCOVERY}?limit=${PAGE}&offset=${offset}`, {
    headers: { accept: 'application/json', 'user-agent': 'ai-product-index-catalog' },
  });
  if (!resp.ok) throw new Error(`discovery HTTP ${resp.status} at offset ${offset}`);
  return resp.json();
}

const clean = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function normalize(record) {
  const accept = record.accepts?.[0] ?? {};
  let host = '';
  try {
    host = new URL(record.resource).host;
  } catch {
    return null;
  }

  const atomic = accept.maxAmountRequired ?? accept.amount ?? null;
  const asset = String(accept.asset ?? '').toLowerCase();
  const known = ASSETS[asset];
  const price = known && atomic && /^\d+$/.test(String(atomic))
    ? Number(atomic) / 10 ** known.decimals
    : null;

  const info = record.extensions?.bazaar?.info ?? {};
  const method = clean(info.input?.method ?? accept.outputSchema?.input?.method ?? '', 8).toUpperCase();

  return {
    url: record.resource,
    host,
    description: clean(record.description ?? accept.description ?? '', 400),
    method: method || null,
    chain: CHAINS[accept.network] ?? accept.network ?? null,
    price,
    price_atomic: atomic ?? null,
    asset: known?.symbol ?? (accept.asset ?? null),
    pay_to: accept.payTo ?? null,
    x402_version: record.x402Version ?? null,
    updated: record.lastUpdated ?? null,
  };
}


const raw = [];
let reported = null;
for (let i = 0; i < MAX_PAGES; i += 1) {
  const body = await page(raw.length);
  const batch = body.items ?? [];
  reported = body.pagination?.total ?? reported;
  raw.push(...batch);
  process.stderr.write(`\rfetched ${raw.length}${reported ? `/${reported}` : ''}`);
  const complete = reported === null ? batch.length < PAGE : raw.length >= reported;
  if (batch.length === 0 || complete) break;
}
process.stderr.write('\n');
if (raw.length === 0 || raw.length < (reported ?? 0) * MIN_CATALOG_SHARE) {
  throw new Error(`discovery returned ${raw.length} of ${reported ?? 'an unknown number of'} endpoints; nothing was written, so the previous catalog stays published`);
}

const byUrl = new Map();
let skipped = 0;
for (const record of raw) {
  const entry = normalize(record);
  if (!entry) { skipped += 1; continue; }
  byUrl.set(entry.url, entry);
}

const endpoints = [...byUrl.values()].sort((a, b) => a.url.localeCompare(b.url));


const tally = (values) => {
  const counts = new Map();
  for (const v of values) if (v != null) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
};

const priced = endpoints.map((e) => e.price).filter((p) => typeof p === 'number' && p > 0).sort((a, b) => a - b);
const at = (q) => (priced.length ? priced[Math.min(priced.length - 1, Math.floor(priced.length * q))] : null);
const hosts = tally(endpoints.map((e) => e.host));

const stats = {
  source: 'Coinbase CDP x402 Bazaar',
  source_url: DISCOVERY,
  fetched: new Date().toISOString().slice(0, 10),
  endpoints: endpoints.length,
  hosts: hosts.length,
  concentration: {
    top_10_hosts_share: hosts.length
      ? Number((hosts.slice(0, 10).reduce((n, [, c]) => n + c, 0) / endpoints.length).toFixed(3))
      : 0,
    note: 'A handful of operators publish thousands of endpoints each, so the endpoint count overstates the number of distinct services.',
  },
  by_chain: Object.fromEntries(tally(endpoints.map((e) => e.chain))),
  by_version: Object.fromEntries(tally(endpoints.map((e) => e.x402_version))),
  by_method: Object.fromEntries(tally(endpoints.map((e) => e.method))),
  price_usd: {
    priced: priced.length,
    unpriced: endpoints.length - priced.length,
    min: priced[0] ?? null,
    p50: at(0.5),
    p90: at(0.9),
    max: priced.at(-1) ?? null,
  },
  top_hosts: hosts.slice(0, 25).map(([host, count]) => ({ host, endpoints: count })),
};

const INDEX_FIELDS = ['url', 'host', 'description', 'price', 'chain', 'method', 'x402_version'];
const indexJson = serializeSearchIndex({
  $comment: 'Compact search index over the parts listed in api/x402/catalog.json. rows are positional, keyed by `fields`.',
  fetched: stats.fetched,
  count: endpoints.length,
  fields: INDEX_FIELDS,
}, endpoints.map((e) => [e.url, e.host, clean(e.description, 200), e.price, e.chain, e.method, e.x402_version]));
if (Buffer.byteLength(indexJson) > MAX_ASSET_BYTES) {
  throw new Error(`x402 search index exceeds ${MAX_ASSET_BYTES} bytes (${Buffer.byteLength(indexJson)} bytes); nothing was written, so the previous catalog stays published`);
}

mkdirSync(join(ROOT, 'api', 'x402'), { recursive: true });
const catalogDir = join(ROOT, 'api', 'x402');
const manifest = writeCatalogParts(catalogDir, {
  comment: 'A normalized mirror of the Coinbase CDP x402 Bazaar, republished so it can be searched. The facts belong to the endpoint operators; the normalization, search and aggregates are the contribution. Refreshed weekly; report a wrong or unwanted entry at https://github.com/110kc3/seo/issues and it will be removed. The endpoints are split across the files listed in `parts`, sorted by URL, so each file stays under the hosting size limit.',
  source: stats.source,
  sourceUrl: DISCOVERY,
  fetched: stats.fetched,
  publicBase: `${BASE}/api/x402`,
  endpoints,
});

writeFileSync(join(ROOT, 'api', 'x402', 'stats.json'), `${JSON.stringify(stats, null, 2)}\n`);

writeFileSync(join(ROOT, 'api', 'x402', 'index.json'), indexJson);

const mb = (p) => (statSync(join(ROOT, p)).size / 1048576).toFixed(1);
console.log(`x402 catalog: ${endpoints.length} endpoints across ${hosts.length} hosts`
  + `${skipped ? `, ${skipped} skipped (unusable resource URL)` : ''}`);
console.log(`  chains: ${Object.entries(stats.by_chain).slice(0, 4).map(([k, v]) => `${k} ${v}`).join(', ')}`);
console.log(`  price:  min $${stats.price_usd.min} · p50 $${stats.price_usd.p50} · p90 $${stats.price_usd.p90} · max $${stats.price_usd.max}`);
console.log(`  top 10 hosts hold ${(stats.concentration.top_10_hosts_share * 100).toFixed(1)}% of all endpoints`);
console.log(`  wrote api/x402/catalog.json with ${manifest.parts.length} part(s): ${manifest.parts.map((part) => `${part.url.split('/').at(-1)} ${mb(`api/x402/${part.url.split('/').at(-1)}`)} MB`).join(', ')}; index.json ${mb('api/x402/index.json')} MB`);
