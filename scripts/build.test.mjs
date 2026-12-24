import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { validate, esc } from './validate.mjs';
import { withoutListingText } from './listing-text.mjs';
import { snippetFor } from '../worker/audit.js';

const execFileAsync = promisify(execFile);
const REPO = fileURLToPath(new URL('../', import.meta.url));
const BUILD_SOURCES = ['scripts', 'worker', 'templates', 'site.config.json', 'package.json', 'README.md'];

const listingWith = (over) => ({
  slug: 'hostile-text',
  name: 'Hostile Text',
  url: 'https://hostile-text.example.com',
  description: 'A listing used only by the build test, long enough for the schema.',
  category: 'api',
  pricing: 'free',
  ...over,
});

async function buildHomepage(submission) {
  const dir = await mkdtemp(join(tmpdir(), 'build-'));
  try {
    for (const source of BUILD_SOURCES) await cp(join(REPO, source), join(dir, source), { recursive: true });
    await mkdir(join(dir, 'listings'));
    await writeFile(join(dir, 'listings', `${submission.slug}.json`), JSON.stringify({
      ...submission, created: '2026-01-01', github_user: 'submitter', tier: 'free',
    }));
    await execFileAsync(process.execPath, [join(dir, 'scripts', 'build.mjs')], { cwd: dir });
    return await readFile(join(dir, 'index.html'), 'utf8');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('replacement patterns in a listing reach the homepage as literal text', async () => {
  const name = "Pay $& go $$ $'";
  const description = "Costs US$$5 per call, or $& and $` and $' and $1 and $<name> and {{BASE}} for a plan.";
  const submission = listingWith({ name, description });
  assert.equal(validate(submission).ok, true, 'the registration accepts this text');

  const html = await buildHomepage(submission);
  assert.ok(html.includes(`<br>${esc(description)}</li>`));
  assert.ok(html.includes(`>${esc(name)}</a>`));
  assert.ok(!html.includes('{{LISTINGS_HTML}}'));
});

test('page checks ignore text that a submitter controls', async () => {
  const traps = '[object Object] {{APEX}}\nundefined\nnull 7 checks';
  const submission = listingWith({ name: '[object Object]', description: traps });
  assert.equal(validate(submission).ok, true, 'the registration accepts this text');

  const html = await buildHomepage(submission);
  assert.ok(html.includes('[object Object]'));
  const checked = withoutListingText(html);
  assert.doesNotMatch(checked, /\[object Object\]|\{\{APEX\}\}|^\s*undefined\s*$/m);
  assert.match(checked, /<h1[^>]*>[^<]/);

  const row = '<td><a href="https://index.example.com/l/a.html">[object Object]</a></td>';
  assert.equal(withoutListingText(row), '<td></td>');
});

test('a listing cannot multiply the homepage size', async () => {
  const plain = listingWith({ description: 'ab'.repeat(250) });
  const hostile = listingWith({ description: '$`'.repeat(250) });
  assert.equal(validate(hostile).ok, true);

  const plainHtml = await buildHomepage(plain);
  const hostileHtml = await buildHomepage(hostile);
  assert.equal(hostileHtml.length, plainHtml.length);
  assert.equal(hostileHtml.split('<!DOCTYPE html>').length, 2);
});

test('snippets keep replacement patterns in the audited origin literal', () => {
  const origin = 'https://a$&b.example';
  assert.ok(snippetFor('canonical', origin).includes(origin));
});
