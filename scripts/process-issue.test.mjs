import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const REPO = fileURLToPath(new URL('../', import.meta.url));

async function sandbox(listings = {}, ledger = null) {
  const dir = await mkdtemp(join(tmpdir(), 'process-issue-'));
  await cp(join(REPO, 'scripts'), join(dir, 'scripts'), { recursive: true });
  await cp(join(REPO, 'site.config.json'), join(dir, 'site.config.json'));
  await mkdir(join(dir, 'listings'));
  for (const [slug, listing] of Object.entries(listings)) {
    await writeFile(join(dir, 'listings', `${slug}.json`), JSON.stringify(listing, null, 2) + '\n');
  }
  if (ledger) await writeFile(join(dir, 'payments.json'), JSON.stringify(ledger, null, 2) + '\n');
  return dir;
}

async function run(dir, env) {
  const outFile = join(dir, 'gh_output');
  await writeFile(outFile, '');
  const opts = {
    env: { ...process.env, SKIP_LIVENESS: '1', GITHUB_OUTPUT: outFile, ...env },
    cwd: dir,
  };
  let code = 0;
  try {
    await execFileAsync(process.execPath, [join(dir, 'scripts', 'process-issue.mjs')], opts);
  } catch (e) {
    code = typeof e.code === 'number' ? e.code : 1;
  }
  const read = async (p) => readFile(join(dir, p), 'utf8').catch(() => '');
  return { code, dir, result: await read('result.md'), output: await read('gh_output') };
}

function rejection(md) {
  const m = md.match(/````json\s*\n([\s\S]*?)````/);
  assert.ok(m, `no json block in result.md:\n${md}`);
  return JSON.parse(m[1]);
}

const listing = (over = {}) => ({
  slug: 'test-product',
  name: 'Test Product',
  url: 'https://test-product.example.com',
  description: 'A product used only by the test suite, long enough to satisfy the schema.',
  category: 'api',
  pricing: 'free',
  ...over,
});

const stored = (over = {}) => ({
  ...listing(),
  created: '2026-01-01',
  github_user: 'original-owner',
  tier: 'free',
  ...over,
});

const issue = (payload, over = {}) => ({
  ISSUE_TITLE: '[register] Test Product',
  ISSUE_USER: 'submitter',
  ISSUE_BODY: '```json\n' + JSON.stringify(payload, null, 2) + '\n```',
  ...over,
});


test('register writes the listing, the reply and the workflow outputs', async () => {
  const dir = await sandbox();
  const r = await run(dir, issue(listing()));

  assert.equal(r.code, 0, `expected acceptance, got:\n${r.result}`);
  const written = JSON.parse(await readFile(join(dir, 'listings', 'test-product.json'), 'utf8'));
  assert.equal(written.slug, 'test-product');
  assert.equal(written.github_user, 'submitter');
  assert.equal(written.tier, 'free');
  assert.match(written.created, /^\d{4}-\d{2}-\d{2}$/);

  assert.match(r.result, /## Registered/);
  assert.match(r.output, /slug=test-product/);
  assert.match(r.output, /verb=Add/);
});

test('survey answers never reach the listing and a bad answer does not reject it', async () => {
  for (const survey of [{ blocker: 'first_users', follow_up_ok: true }, { blocker: 'something else', follow_up_ok: 'maybe' }]) {
    const dir = await sandbox();
    const r = await run(dir, issue(listing(survey)));
    assert.equal(r.code, 0, r.result);
    const written = JSON.parse(await readFile(join(dir, 'listings', 'test-product.json'), 'utf8'));
    assert.equal('blocker' in written || 'follow_up_ok' in written, false);
  }
});

test('a repository sent as the mcp endpoint is stored as documentation and explained', async () => {
  const dir = await sandbox();
  const repository = 'https://github.com/owner/server';
  const r = await run(dir, issue(listing({ machine_endpoints: { mcp: repository } })));

  assert.equal(r.code, 0, `expected acceptance, got:\n${r.result}`);
  const written = JSON.parse(await readFile(join(dir, 'listings', 'test-product.json'), 'utf8'));
  assert.deepEqual(written.machine_endpoints, { mcp_docs: repository });
  assert.match(r.result, /stored as `mcp_docs`/);
  assert.match(r.result, /owner-report\.html\?slug=test-product&from=reply/);
});

test('a dropped mcp URL is not reported as stored', async () => {
  const dir = await sandbox();
  const endpoints = { mcp: 'https://github.com/owner/server', mcp_docs: 'https://docs.example.com/mcp' };
  const r = await run(dir, issue(listing({ machine_endpoints: endpoints })));
  assert.equal(r.code, 0);
  const written = JSON.parse(await readFile(join(dir, 'listings', 'test-product.json'), 'utf8'));
  assert.deepEqual(written.machine_endpoints, { mcp_docs: endpoints.mcp_docs });
  assert.match(r.result, /not stored/);
});

test('a listing name cannot add links or mentions to the reply', async () => {
  const name = '@someone [click](https://phish.example.net) `x`';
  const r = await run(await sandbox(), issue(listing({ name })));
  assert.equal(r.code, 0);
  assert.ok(r.result.includes("`@someone [click](https://phish.example.net) 'x'` is now in"));
});

test('the inherited object key constructor cannot be registered', async () => {
  const r = await run(await sandbox(), issue(listing({ slug: 'constructor' })));
  assert.equal(r.code, 1);
  assert.match(rejection(r.result).errors.join(), /reserved/);
});

for (const [url, keepsHistory] of [
  ['https://test-product.example.com/new-page', true],
  ['https://www.test-product.example.com', true],
  ['https://other-site.example.org', false],
]) {
  test(`an update to ${url} ${keepsHistory ? 'keeps' : 'clears'} the site state`, async () => {
    const dir = await sandbox({ 'test-product': stored() });
    const files = ['scores.json', 'score-history.json', 'health.json', 'health-weeks.json'];
    for (const file of files) await writeFile(join(dir, file), JSON.stringify({ 'test-product': [1], kept: [2] }));
    const r = await run(dir, issue(listing({ url }), { ISSUE_TITLE: '[update] Test', ISSUE_USER: 'original-owner' }));
    assert.equal(r.code, 0, r.result);
    for (const file of files) {
      const state = JSON.parse(await readFile(join(dir, file), 'utf8'));
      assert.equal('test-product' in state, keepsHistory, file);
      assert.ok('kept' in state, file);
    }
  });
}

test('update keeps the fields the submitter does not own', async () => {
  const dir = await sandbox({ 'test-product': stored({ tier: 'featured' }) });
  const r = await run(dir, issue(listing({ description: 'An updated description, still long enough for the schema.' }), {
    ISSUE_TITLE: '[update] Test Product',
    ISSUE_USER: 'original-owner',
  }));

  assert.equal(r.code, 0, `expected acceptance, got:\n${r.result}`);
  const written = JSON.parse(await readFile(join(dir, 'listings', 'test-product.json'), 'utf8'));
  assert.match(written.description, /An updated description/);
  assert.equal(written.tier, 'featured');
  assert.equal(written.created, '2026-01-01');
  assert.equal(written.github_user, 'original-owner');
  assert.match(r.output, /verb=Update/);
});

test('a submitter cannot grant themselves a paid tier through register', async () => {
  const dir = await sandbox();
  const r = await run(dir, issue(listing({ tier: 'featured', github_user: 'somebody-else', created: '1999-01-01' })));

  assert.equal(r.code, 0, `expected acceptance, got:\n${r.result}`);
  const written = JSON.parse(await readFile(join(dir, 'listings', 'test-product.json'), 'utf8'));
  assert.equal(written.tier, 'free', 'submitter granted themselves a paid tier');
  assert.equal(written.github_user, 'submitter', 'submitter attributed the listing to someone else');
  assert.notEqual(written.created, '1999-01-01', 'submitter forged the creation date');
});


test('only the original submitter can update a listing', async () => {
  const dir = await sandbox({ 'test-product': stored() });
  const r = await run(dir, issue(listing(), {
    ISSUE_TITLE: '[update] Test Product',
    ISSUE_USER: 'an-impostor',
  }));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'not_owner');
});

test('the repo owner can update anyone listing', async () => {
  const dir = await sandbox({ 'test-product': stored() });
  const cfg = JSON.parse(await readFile(join(REPO, 'site.config.json'), 'utf8'));
  const r = await run(dir, issue(listing({ description: 'Owner-edited description, long enough for the schema.' }), {
    ISSUE_TITLE: '[update] Test Product',
    ISSUE_USER: cfg.repo.split('/')[0],
  }));

  assert.equal(r.code, 0, `expected acceptance, got:\n${r.result}`);
});

const removal = (slug, user) => ({
  ISSUE_TITLE: '[remove] Test Product',
  ISSUE_USER: user,
  ISSUE_BODY: '```json\n' + JSON.stringify({ slug }) + '\n```',
});

const listingExists = (dir, slug) => readFile(join(dir, 'listings', `${slug}.json`)).then(() => true, () => false);

test('the original submitter can remove their own listing', async () => {
  const dir = await sandbox({ 'test-product': stored() });
  const r = await run(dir, removal('test-product', 'original-owner'));

  assert.equal(r.code, 0, `expected acceptance, got:\n${r.result}`);
  assert.equal(await listingExists(dir, 'test-product'), false);
  assert.match(r.result, /## Removed/);
  assert.match(r.result, /Your listing `test-product`/);
  assert.match(r.output, /verb=Remove/);
  assert.match(r.output, /expected_status=404/);
});

test('removal also forgets the slug in public score and strike files', async () => {
  const dir = await sandbox({ 'test-product': stored() });
  const keep = { 'other-product': { score: 50 } };
  for (const name of ['scores.json', 'score-history.json', 'health.json', 'health-weeks.json']) {
    await writeFile(join(dir, name), JSON.stringify({ ...keep, 'test-product': { score: 1 } }, null, 2) + '\n');
  }
  const r = await run(dir, removal('test-product', 'original-owner'));

  assert.equal(r.code, 0, `expected acceptance, got:\n${r.result}`);
  for (const name of ['scores.json', 'score-history.json', 'health.json', 'health-weeks.json']) {
    assert.deepEqual(JSON.parse(await readFile(join(dir, name), 'utf8')), keep);
  }
});

test('nobody else can remove a listing, and the request is handed to the owner instead of closed', async () => {
  const dir = await sandbox({ 'test-product': stored() });
  const r = await run(dir, removal('test-product', 'an-impostor'));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'not_owner');
  assert.equal(await listingExists(dir, 'test-product'), true);
  assert.match(r.output, /keep_open=true/);
  assert.match(r.result, /stays open until they handle it/);
});

test('a removal without usable json is also handed to the owner', async () => {
  const dir = await sandbox({ 'test-product': stored() });
  const r = await run(dir, { ISSUE_TITLE: '[remove] Please delist us', ISSUE_USER: 'operator', ISSUE_BODY: 'Please remove our product.' });

  assert.equal(r.code, 1);
  assert.match(r.output, /keep_open=true/);
});

test('a rejected update is closed as usual, not handed to the owner', async () => {
  const dir = await sandbox({ 'test-product': stored() });
  const r = await run(dir, issue(listing(), { ISSUE_TITLE: '[update] Test Product', ISSUE_USER: 'an-impostor' }));

  assert.equal(rejection(r.result).code, 'not_owner');
  assert.doesNotMatch(r.output, /keep_open/);
});

test('the repo owner can remove anyone listing', async () => {
  const dir = await sandbox({ 'test-product': stored() });
  const cfg = JSON.parse(await readFile(join(REPO, 'site.config.json'), 'utf8'));
  const r = await run(dir, removal('test-product', cfg.repo.split('/')[0]));

  assert.equal(r.code, 0, `expected acceptance, got:\n${r.result}`);
  assert.equal(await listingExists(dir, 'test-product'), false);
});

test('removing an unknown or path-escaping slug is refused', async () => {
  const dir = await sandbox({ 'test-product': stored() });
  const missing = await run(dir, removal('no-such-product', 'original-owner'));
  assert.equal(rejection(missing.result).code, 'not_found');
  const escaping = await run(dir, removal('../site.config', 'original-owner'));
  assert.equal(escaping.code, 1);
  assert.equal(await listingExists(dir, 'test-product'), true);
});

test('a missing issue author is an internal error, not an anonymous listing', async () => {
  const dir = await sandbox();
  const r = await run(dir, issue(listing(), { ISSUE_USER: '' }));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'internal');
});


test('a slug cannot be registered twice', async () => {
  const dir = await sandbox({ 'test-product': stored() });
  const r = await run(dir, issue(listing()));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'duplicate');
});

test('the same url cannot be registered under a second slug', async () => {
  const dir = await sandbox({ 'first-slug': stored({ slug: 'first-slug' }) });
  const r = await run(dir, issue(listing({ slug: 'second-slug' })));

  assert.equal(r.code, 1);
  const j = rejection(r.result);
  assert.equal(j.code, 'duplicate');
  assert.match(j.errors[0], /first-slug/);
});

test('url matching ignores the cosmetic differences a resubmitter would vary', async () => {
  const dir = await sandbox({ 'first-slug': stored({ slug: 'first-slug', url: 'https://test-product.example.com' }) });
  const r = await run(dir, issue(listing({ slug: 'second-slug', url: 'https://TEST-PRODUCT.example.com/' })));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'duplicate');
});

test('an account cannot exceed the per-user listing cap', async () => {
  const { MAX_LISTINGS_PER_USER } = await import('./validate.mjs');
  const existing = {};
  for (let i = 0; i < MAX_LISTINGS_PER_USER; i += 1) {
    existing[`filler-${i}`] = stored({
      slug: `filler-${i}`,
      url: `https://filler-${i}.example.com`,
      github_user: 'submitter',
    });
  }
  const dir = await sandbox(existing);
  const r = await run(dir, issue(listing()));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'account_cap');
});

test('curated and seed listings do not consume an account cap slot', async () => {
  const { MAX_LISTINGS_PER_USER } = await import('./validate.mjs');
  const existing = {};
  for (let i = 0; i < MAX_LISTINGS_PER_USER * 3; i += 1) {
    existing[`curated-${i}`] = stored({
      slug: `curated-${i}`,
      url: `https://curated-${i}.example.com`,
      github_user: 'submitter',
      origin: i % 2 === 0 ? 'curated' : 'seed',
    });
  }
  const dir = await sandbox(existing);
  const r = await run(dir, issue(listing()));

  assert.equal(r.code, 0, 'curated entries should not block a registration');
  const written = JSON.parse(await readFile(join(dir, 'listings', 'test-product.json'), 'utf8'));
  assert.equal(written.origin, 'self-registered');
});

test('a submitter cannot claim to be curated to escape the cap', async () => {
  const { MAX_LISTINGS_PER_USER } = await import('./validate.mjs');
  const existing = {};
  for (let i = 0; i < MAX_LISTINGS_PER_USER; i += 1) {
    existing[`filler-${i}`] = stored({
      slug: `filler-${i}`,
      url: `https://filler-${i}.example.com`,
      github_user: 'submitter',
      origin: 'self-registered',
    });
  }
  const dir = await sandbox(existing);
  const r = await run(dir, issue(listing({
    submitted_by: 'registry (curated)',
    origin: 'curated',
  })));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'account_cap');
});

test('a listing with no origin still counts toward the cap', async () => {
  const { MAX_LISTINGS_PER_USER } = await import('./validate.mjs');
  const existing = {};
  for (let i = 0; i < MAX_LISTINGS_PER_USER; i += 1) {
    const row = stored({ slug: `legacy-${i}`, url: `https://legacy-${i}.example.com`, github_user: 'submitter' });
    delete row.origin;
    existing[`legacy-${i}`] = row;
  }
  const dir = await sandbox(existing);
  const r = await run(dir, issue(listing()));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'account_cap');
});

test('an update cannot launder a curated listing into a self-registered one', async () => {
  const dir = await sandbox({
    'test-product': stored({ slug: 'test-product', github_user: 'submitter', origin: 'curated' }),
  });
  const r = await run(dir, issue(listing({ origin: 'self-registered' }), { ISSUE_TITLE: '[update] Test Product' }));

  assert.equal(r.code, 0);
  const written = JSON.parse(await readFile(join(dir, 'listings', 'test-product.json'), 'utf8'));
  assert.equal(written.origin, 'curated', 'origin survived an update it should not have');
});


test('a raw json body with no fence is accepted', async () => {
  const dir = await sandbox();
  const r = await run(dir, issue(listing(), { ISSUE_BODY: JSON.stringify(listing()) }));

  assert.equal(r.code, 0, `expected acceptance, got:\n${r.result}`);
});

test('an unlabelled code fence is accepted', async () => {
  const dir = await sandbox();
  const r = await run(dir, issue(listing(), { ISSUE_BODY: '```\n' + JSON.stringify(listing()) + '\n```' }));

  assert.equal(r.code, 0, `expected acceptance, got:\n${r.result}`);
});

test('malformed json is rejected with a reason, not a stack trace', async () => {
  const dir = await sandbox();
  const r = await run(dir, issue(listing(), { ISSUE_BODY: '```json\n{"slug": "x",,}\n```' }));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'bad_json');
});

test('a body with no json at all is rejected', async () => {
  const dir = await sandbox();
  const r = await run(dir, issue(listing(), { ISSUE_BODY: 'hello, I would like to be listed please' }));

  assert.equal(r.code, 1);
  assert.ok(['no_json', 'bad_json'].includes(rejection(r.result).code));
});

test('an oversized body is refused before it is parsed', async () => {
  const dir = await sandbox();
  const r = await run(dir, issue(listing(), { ISSUE_BODY: 'x'.repeat(21 * 1024) }));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'too_large');
});

test('a slug that tries to escape the listings directory is refused', async () => {
  const dir = await sandbox();
  const r = await run(dir, issue(listing({ slug: '../../../etc/passwd' })));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).ok, false);
});

test('backticks in a name cannot break out of the reply markdown', async () => {
  const dir = await sandbox();
  const r = await run(dir, issue(listing({ name: 'Ev`il ```json Product' })));

  if (r.code === 0) {
    const fences = r.result.match(/^````json$/gm) ?? [];
    assert.equal(fences.length, 1, `reply markdown has ${fences.length} json fences:\n${r.result}`);
  } else {
    assert.equal(rejection(r.result).ok, false);
  }
});


test('an upgrade to an unknown tier is refused', async () => {
  const dir = await sandbox({ 'test-product': stored() });
  const r = await run(dir, issue({ slug: 'test-product', tier: 'platinum', rail: 'x402' }, {
    ISSUE_TITLE: '[upgrade] Test Product',
    ISSUE_USER: 'original-owner',
  }));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'invalid');
});

test('an upgrade for someone else listing is refused before payment is looked at', async () => {
  const dir = await sandbox({ 'test-product': stored() });
  const r = await run(dir, issue({ slug: 'test-product', tier: 'verified', rail: 'x402', receipt: { transaction: `0x${'a'.repeat(64)}` } }, {
    ISSUE_TITLE: '[upgrade] Test Product',
    ISSUE_USER: 'an-impostor',
  }));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'not_owner');
});

test('a card payment is routed to manual reconciliation, not rejected as invalid', async () => {
  const dir = await sandbox({ 'test-product': stored() });
  const r = await run(dir, issue({ slug: 'test-product', tier: 'verified', rail: 'card' }, {
    ISSUE_TITLE: '[upgrade] Test Product',
    ISSUE_USER: 'original-owner',
  }));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'manual_reconciliation');
});

test('a receipt that is not a transaction hash is refused', async () => {
  const dir = await sandbox({ 'test-product': stored() });
  const r = await run(dir, issue({ slug: 'test-product', tier: 'verified', rail: 'x402', receipt: { transaction: 'not-a-hash' } }, {
    ISSUE_TITLE: '[upgrade] Test Product',
    ISSUE_USER: 'original-owner',
  }));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'invalid');
});

test('a transaction already in the ledger cannot buy a second upgrade', async () => {
  const tx = `0x${'b'.repeat(64)}`;
  const dir = await sandbox(
    { 'test-product': stored() },
    { [tx]: { slug: 'some-other-listing', tier: 'featured', date: '2026-07-01' } },
  );
  const r = await run(dir, issue({ slug: 'test-product', tier: 'verified', rail: 'x402', receipt: { transaction: tx } }, {
    ISSUE_TITLE: '[upgrade] Test Product',
    ISSUE_USER: 'original-owner',
  }));

  assert.equal(r.code, 1);
  const j = rejection(r.result);
  assert.equal(j.code, 'receipt_already_used');
  assert.match(j.errors[0], /some-other-listing/);
});

test('the ledger is matched case-insensitively, so recasing a hash does not reuse it', async () => {
  const tx = `0x${'c'.repeat(64)}`;
  const dir = await sandbox(
    { 'test-product': stored() },
    { [tx]: { slug: 'some-other-listing', tier: 'featured', date: '2026-07-01' } },
  );
  const r = await run(dir, issue({ slug: 'test-product', tier: 'verified', rail: 'x402', receipt: { transaction: tx.toUpperCase().replace('0X', '0x') } }, {
    ISSUE_TITLE: '[upgrade] Test Product',
    ISSUE_USER: 'original-owner',
  }));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'receipt_already_used');
});

test('an upgrade of a listing that does not exist is refused', async () => {
  const dir = await sandbox();
  const r = await run(dir, issue({ slug: 'test-product', tier: 'verified', rail: 'x402' }, {
    ISSUE_TITLE: '[upgrade] Test Product',
    ISSUE_USER: 'original-owner',
  }));

  assert.equal(r.code, 1);
  assert.equal(rejection(r.result).code, 'not_found');
});

test('the title prefix selects the mode in any letter case', async () => {
  const dir = await sandbox({ 'test-product': stored() });
  const r = await run(dir, issue(listing(), { ISSUE_TITLE: '[Update] Test Product', ISSUE_USER: 'original-owner' }));
  assert.equal(r.code, 0, r.result);
  assert.match(r.output, /verb=Update/);
});

test('the offer line appears only for a new registration', async () => {
  const { offerIsOpen } = await import('./offer-test.mjs');
  const shown = offerIsOpen(new Date().toISOString().slice(0, 10));
  const added = await run(await sandbox(), issue(listing()));
  assert.equal(added.result.includes('/search-pages.html'), shown);
  const updated = await run(await sandbox({ 'test-product': stored() }), issue(listing(), { ISSUE_TITLE: '[update] X', ISSUE_USER: 'original-owner' }));
  assert.equal(updated.code, 0, updated.result);
  assert.equal(updated.result.includes('/search-pages.html'), false);
});

test('a paid or robot-protected site can register, a dead one cannot', async () => {
  const submit = async (status, stored_ = {}, over = {}) => {
    const dir = await sandbox(stored_);
    await writeFile(join(dir, 'answer.mjs'), `globalThis.fetch = async () => new Response('', { status: ${status} });`);
    const result = await run(dir, issue(listing({ page_check: 'not_verified' }), { SKIP_LIVENESS: '0', NODE_OPTIONS: `--import ${join(dir, 'answer.mjs')}`, ...over }));
    return { ...result, saved: await readFile(join(dir, 'listings', 'test-product.json'), 'utf8').then(JSON.parse, () => null) };
  };
  for (const [status, mark] of [[200, undefined], [402, undefined], [403, 'not_verified']]) {
    const { code, saved, result } = await submit(status);
    assert.equal(code, 0, result);
    assert.equal(saved.page_check, mark, status);
    assert.equal(result.includes('Page check: not verified'), Boolean(mark), status);
  }
  const dead = await submit(404);
  assert.equal(dead.saved, null);
  assert.deepEqual(rejection(dead.result).errors.map((e) => e.replace(/https:.*/, 'URL')), ['url liveness check failed: HTTP 404 from URL']);

  const reopened = await submit(200, { 'test-product': stored({ page_check: 'not_verified' }) }, { ISSUE_TITLE: '[update] X', ISSUE_USER: 'original-owner' });
  assert.equal(reopened.code, 0, reopened.result);
  assert.equal('page_check' in reopened.saved, false);
});
