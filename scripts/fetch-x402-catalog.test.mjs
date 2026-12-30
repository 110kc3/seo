import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../', import.meta.url));

async function fetchCatalog(t, { total, pageSize, available }) {
  const root = await mkdtemp(join(tmpdir(), 'x402-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(join(REPO, 'scripts'), join(root, 'scripts'), { recursive: true });
  await cp(join(REPO, 'site.config.json'), join(root, 'site.config.json'));
  await mkdir(join(root, 'worker'));
  await cp(join(REPO, 'worker/catalog-text.js'), join(root, 'worker/catalog-text.js'));
  await mkdir(join(root, 'api/x402'), { recursive: true });
  await writeFile(join(root, 'api/x402/index.json'), 'previous');
  const stub = `globalThis.fetch = async (url) => {
    const offset = Number(new URL(url).searchParams.get('offset'));
    const count = Math.max(0, Math.min(${pageSize}, ${available} - offset));
    const items = Array.from({ length: count }, (_, i) => ({ resource: 'https://host.example/' + (offset + i), accepts: [] }));
    return new Response(JSON.stringify({ items, pagination: { total: ${total} } }));
  };`;
  await writeFile(join(root, 'stub.mjs'), stub);
  const code = await new Promise((resolve) => {
    execFile(process.execPath, ['--import', join(root, 'stub.mjs'), join(root, 'scripts/fetch-x402-catalog.mjs')],
      (error) => resolve(error ? error.code : 0));
  });
  return { code, index: await readFile(join(root, 'api/x402/index.json'), 'utf8') };
}

test('pages shorter than requested are followed until the reported total', async (t) => {
  const { code, index } = await fetchCatalog(t, { total: 1200, pageSize: 500, available: 1200 });
  assert.equal(code, 0);
  assert.equal(JSON.parse(index).count, 1200);
});

test('a truncated catalog leaves the previous one in place', async (t) => {
  const { code, index } = await fetchCatalog(t, { total: 52403, pageSize: 500, available: 500 });
  assert.notEqual(code, 0);
  assert.equal(index, 'previous');
});
