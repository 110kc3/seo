import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MAX_ASSET_BYTES } from './asset-sizes.mjs';
import { writeCatalogParts } from './catalog-parts.mjs';
import { serializeSearchIndex } from '../worker/catalog-text.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = JSON.parse(readFileSync(join(ROOT, 'site.config.json'), 'utf8')).base.replace(/\/+$/, '');
const REGISTRY = 'https://registry.modelcontextprotocol.io/v0/servers';
const PAGE = 100;
const MAX_PAGES = 10_000;
const ATTEMPTS = 4;
const RETRY_DELAY_MS = Number(process.env.CATALOG_RETRY_DELAY_MS ?? 5000);
const OFFICIAL = 'io.modelcontextprotocol.registry/official';

const clean = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function requestPage(cursor) {
  const url = new URL(REGISTRY);
  url.searchParams.set('limit', String(PAGE));
  url.searchParams.set('version', 'latest');
  if (cursor) url.searchParams.set('cursor', cursor);
  const resp = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'ai-product-index-catalog' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!resp.ok) throw new Error(`registry HTTP ${resp.status}`);
  return resp.json();
}

async function page(cursor) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await requestPage(cursor);
    } catch (error) {
      if (attempt === ATTEMPTS) throw error;
      await wait(RETRY_DELAY_MS * attempt);
    }
  }
}

const raw = [];
let cursor = '';
for (let i = 0; i < MAX_PAGES; i += 1) {
  const body = await page(cursor);
  raw.push(...(body.servers ?? []));
  cursor = body.metadata?.nextCursor ?? '';
  if (!cursor) break;
}

if (cursor || raw.length === 0) {
  throw new Error(`the registry listing is incomplete after ${raw.length} records; nothing was written, so the previous catalog stays published`);
}

let inactive = 0;
let packagesOnly = 0;
const byUrl = new Map();

for (const item of raw) {
  const meta = item._meta?.[OFFICIAL] ?? {};
  const server = item.server ?? {};
  if (meta.isLatest !== true) continue;
  if (meta.status !== 'active') { inactive += 1; continue; }

  const remotes = Array.isArray(server.remotes) ? server.remotes : [];
  if (!remotes.length) { packagesOnly += 1; continue; }

  for (const remote of remotes) {
    let host;
    try {
      host = new URL(remote.url).host;
    } catch {
      continue;
    }
    byUrl.set(remote.url, {
      url: remote.url,
      host,
      name: server.name ?? null,
      title: clean(server.title ?? server.name ?? '', 120),
      description: clean(server.description ?? '', 400),
      transport: remote.type ?? null,
      auth: Array.isArray(remote.headers) && remote.headers.length ? 'required' : 'none',
      version: server.version ?? null,
      repository: server.repository?.url ?? null,
      website: server.websiteUrl ?? null,
      updated: meta.updatedAt ?? meta.publishedAt ?? null,
    });
  }
}

const servers = [...byUrl.values()].sort((a, b) => a.url.localeCompare(b.url));


const tally = (values) => {
  const counts = new Map();
  for (const v of values) if (v != null) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
};
const hosts = tally(servers.map((s) => s.host));

const stats = {
  source: 'Official MCP Registry',
  source_url: REGISTRY,
  fetched: new Date().toISOString().slice(0, 10),
  remote_endpoints: servers.length,
  hosts: hosts.length,
  scope: {
    rule: 'active + latest + remotely callable',
    registry_records_seen: raw.length,
    excluded_inactive: inactive,
    excluded_packages_only: packagesOnly,
    note: 'Servers distributed only as installable packages are excluded: this catalog answers "what can an agent call right now", not "what exists".',
  },
  by_transport: Object.fromEntries(tally(servers.map((s) => s.transport))),
  by_auth: Object.fromEntries(tally(servers.map((s) => s.auth))),
  top_hosts: hosts.slice(0, 25).map(([host, count]) => ({ host, endpoints: count })),
};

const INDEX_FIELDS = ['url', 'host', 'name', 'title', 'description', 'transport', 'auth'];
const indexJson = serializeSearchIndex({
  $comment: 'Compact search index over the parts listed in api/mcp/catalog.json. rows are positional, keyed by `fields`.',
  fetched: stats.fetched,
  count: servers.length,
  fields: INDEX_FIELDS,
}, servers.map((s) => [s.url, s.host, s.name, s.title, clean(s.description, 200), s.transport, s.auth]));
if (Buffer.byteLength(indexJson) > MAX_ASSET_BYTES) {
  throw new Error(`mcp search index exceeds ${MAX_ASSET_BYTES} bytes (${Buffer.byteLength(indexJson)} bytes); nothing was written, so the previous catalog stays published`);
}

const catalogDir = join(ROOT, 'api', 'mcp');
mkdirSync(catalogDir, { recursive: true });
const manifest = writeCatalogParts(catalogDir, {
  comment: 'Remotely-callable MCP servers, normalized from the official MCP registry so they can be searched. Scope is active + latest + has a remote URL; package-only servers are excluded and counted in stats.json. The facts belong to the server authors. Refreshed weekly; to have an entry corrected or removed, open an issue at https://github.com/110kc3/seo/issues. The servers are split across the files listed in `parts`, sorted by URL, so each file stays under the hosting size limit.',
  source: stats.source,
  sourceUrl: REGISTRY,
  fetched: stats.fetched,
  publicBase: `${BASE}/api/mcp`,
  endpoints: servers,
  entriesKey: 'servers',
});
writeFileSync(join(catalogDir, 'stats.json'), `${JSON.stringify(stats, null, 2)}\n`);
writeFileSync(join(catalogDir, 'index.json'), indexJson);

console.log(`mcp catalog: ${servers.length} remote endpoints across ${hosts.length} hosts in ${manifest.parts.length} part(s)`);
console.log(`  scope: ${raw.length} latest records seen · ${inactive} inactive · ${packagesOnly} package-only (excluded)`);
console.log(`  auth:  ${Object.entries(stats.by_auth).map(([k, v]) => `${k} ${v}`).join(', ')}`);
console.log(`  search index ${(Buffer.byteLength(indexJson) / 1048576).toFixed(1)} MB`);
