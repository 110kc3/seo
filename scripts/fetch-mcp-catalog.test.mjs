import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../', import.meta.url));

async function fetchCatalog(t, { pages, failures }) {
  const root = await mkdtemp(join(tmpdir(), 'mcp-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const path of ['scripts', 'site.config.json']) await cp(join(REPO, path), join(root, path), { recursive: true });
  await mkdir(join(root, 'worker'));
  await cp(join(REPO, 'worker/catalog-text.js'), join(root, 'worker/catalog-text.js'));
  await mkdir(join(root, 'api/mcp'), { recursive: true });
  await writeFile(join(root, 'api/mcp/index.json'), 'previous');
  await writeFile(join(root, 'stub.mjs'), `let failures = ${failures};
  globalThis.fetch = async (url) => {
    const params = new URL(url).searchParams;
    if (params.get('version') !== 'latest') throw new Error('superseded versions requested');
    const number = Number(params.get('cursor') || 0);
    if (number === ${pages} - 1 && failures-- > 0) return new Response('', { status: 503 });
    const server = { name: 'io.test/' + number, description: 'Test', remotes: [{ type: 'streamable-http', url: 'https://h' + number + '.example/mcp' }] };
    const _meta = { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } };
    return Response.json({ servers: [{ server, _meta }], metadata: { nextCursor: number + 1 < ${pages} ? String(number + 1) : '' } });
  };`);
  const code = await new Promise((resolve) => {
    execFile(process.execPath, ['--import', join(root, 'stub.mjs'), join(root, 'scripts/fetch-mcp-catalog.mjs')],
      { env: { ...process.env, CATALOG_RETRY_DELAY_MS: '0' } }, (error) => resolve(error ? error.code : 0));
  });
  return { code, index: await readFile(join(root, 'api/mcp/index.json'), 'utf8') };
}

test('every page is followed past the old limit of 1,000, with retries', async (t) => {
  const { code, index } = await fetchCatalog(t, { pages: 1100, failures: 2 });
  assert.equal(code, 0);
  assert.equal(JSON.parse(index).count, 1100);
});

test('a registry that stays unavailable leaves the previous catalog in place', async (t) => {
  const { code, index } = await fetchCatalog(t, { pages: 3, failures: 100 });
  assert.notEqual(code, 0);
  assert.equal(index, 'previous');
});
