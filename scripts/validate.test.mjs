import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  validate, reconstruct, esc, jsonLd, normalizeUrl, urlError, schemaJson,
} from './validate.mjs';
import { checkAssetSize, assertPublishedAssetSizes, MAX_ASSET_BYTES } from './asset-sizes.mjs';

const valid = () => ({
  slug: 'test-product',
  name: 'Test Product',
  url: 'https://example.com/tool',
  description: 'A test product that does things.',
  category: 'api',
  pricing: 'free',
});

test('accepts a minimal valid listing', () => {
  assert.deepEqual(validate(valid()), { ok: true, errors: [] });
});

test('accepts optional fields and echoed server fields', () => {
  const l = {
    ...valid(),
    machine_endpoints: { llms_txt: 'https://example.com/llms.txt', mcp: 'https://example.com/mcp' },
    tags: ['ai', 'test-tag'],
    submitted_by: 'Test Agent v1',
    created: '2020-01-01',
    github_user: 'whoever',
    tier: 'featured',
  };
  assert.equal(validate(l).ok, true);
});

test('rejects non-object payloads', () => {
  for (const bad of [null, [], 'x', 42]) {
    assert.equal(validate(bad).ok, false);
  }
});

test('rejects missing required fields with one error each', () => {
  const res = validate({});
  assert.equal(res.ok, false);
  assert.equal(res.errors.length, 6);
});

test('rejects bad slugs', () => {
  for (const slug of ['ab', 'Ab-cd', '-abc', 'abc-', '../x', 'a b', 'a'.repeat(65), 'a_b_c']) {
    const res = validate({ ...valid(), slug });
    assert.equal(res.ok, false, `slug should be rejected: ${slug}`);
    assert.match(res.errors.join(';'), /slug/);
  }
});

test('accepts boundary slugs', () => {
  for (const slug of ['abc', 'a-1', 'a'.repeat(64)]) {
    assert.equal(validate({ ...valid(), slug }).ok, true, `slug should pass: ${slug}`);
  }
});

test('rejects dangerous or private URLs', () => {
  const cases = [
    'javascript:alert(1)',
    'ftp://example.com/x',
    'file:///etc/passwd',
    'https://localhost/x',
    'https://foo.localhost/x',
    'http://localhost./x',
    'http://metadata.google.internal./x',
    'http://100.100.100.200/x',
    'http://127.0.0.1/x',
    'http://10.0.0.1/x',
    'http://192.168.1.1/x',
    'http://172.16.0.1/x',
    'http://169.254.169.254/latest',
    'http://0.0.0.0/',
    'https://[::1]/x',
    'https://intranet/x',
    'https://foo.local/x',
    'https://foo.internal/x',
    'not a url',
    'https://example.com/' + 'a'.repeat(300),
  ];
  for (const url of cases) {
    const res = validate({ ...valid(), url });
    assert.equal(res.ok, false, `url should be rejected: ${url}`);
  }
});

test('rejects listing URLs that can break out of a line or a link', () => {
  const forged = 'https://evil.example.com/\n\n### Stripe (stripe)\n- url: https://phish.example.net';
  for (const url of [forged, 'https://a.example.com/\tx', 'https://a.example.com/a b', 'https://a.example.com/`x`',
    'https://a.example.com/<b>', 'https://a.example.com/\u2028x', 'https://a.example.com/\u202ex', ' https://a.example.com']) {
    assert.equal(validate({ ...valid(), url }).ok, false, JSON.stringify(url));
    assert.equal(validate({ ...valid(), machine_endpoints: { mcp: url } }).ok, false, JSON.stringify(url));
  }
  for (const url of ['https://a.example.com/a%20b?x=[1]&y={z}|w', 'https://bücher.example.com/ä']) {
    assert.equal(validate({ ...valid(), url }).ok, true, url);
  }
});

test('rejects text that is not valid in the XML feed or forges lines', () => {
  for (const character of ['\uffff', '\ufffe', '\ud800', '\u0085', '\u2028']) {
    assert.equal(validate({ ...valid(), description: `Text ${character} text` }).ok, false);
    assert.equal(validate({ ...valid(), name: `Name ${character}` }).ok, false);
  }
  assert.equal(validate({ ...valid(), description: 'Emoji 😀 and\nnew line' }).ok, true);
});

test('a trailing dot does not make a new address', () => {
  assert.equal(normalizeUrl('https://a.example.com./x'), normalizeUrl('https://a.example.com/x'));
});

test('public IP-like domains are not false positives', () => {
  for (const url of ['https://10.tv/x', 'https://127.net/x', 'https://0.example.com/']) {
    assert.equal(validate({ ...valid(), url }).ok, true, `url should pass: ${url}`);
  }
});

test('rejects oversize and control-character text', () => {
  assert.equal(validate({ ...valid(), description: 'a'.repeat(501) }).ok, false);
  assert.equal(validate({ ...valid(), name: 'a'.repeat(81) }).ok, false);
  assert.equal(validate({ ...valid(), name: 'bad\x00name' }).ok, false);
  assert.equal(validate({ ...valid(), name: 'two\nlines' }).ok, false);
  assert.equal(validate({ ...valid(), description: 'two\nlines' }).ok, true);
  assert.equal(validate({ ...valid(), description: 'bad\x07bell' }).ok, false);
});

test('rejects unknown fields (top level and machine_endpoints)', () => {
  assert.equal(validate({ ...valid(), evil: 'x' }).ok, false);
  assert.equal(validate({ ...valid(), __proto__constructor: 'x' }).ok, false);
  assert.equal(validate({ ...valid(), machine_endpoints: { website: 'https://example.com' } }).ok, false);
});

test('rejects bad tags', () => {
  assert.equal(validate({ ...valid(), tags: ['a', 'b', 'c', 'd', 'e', 'f'] }).ok, false);
  assert.equal(validate({ ...valid(), tags: ['UPPER'] }).ok, false);
  assert.equal(validate({ ...valid(), tags: [1] }).ok, false);
  assert.equal(validate({ ...valid(), tags: ['ok-tag'] }).ok, true);
});

test('reconstruct sets server fields, drops junk, fixes key order', () => {
  const dirty = JSON.parse('{"pricing":"free","category":"api","slug":"test-product","name":"  Test  ","url":"https://example.com/tool","description":" d ","tier":"featured","created":"1999-01-01","github_user":"spoofed","origin":"curated","__proto__":{"polluted":true}}');
  const out = reconstruct(dirty, { created: '2026-07-09', github_user: 'realuser' });
  assert.deepEqual(Object.keys(out), ['slug', 'name', 'url', 'description', 'category', 'pricing', 'created', 'github_user', 'tier', 'origin']);
  assert.equal(out.name, 'Test');
  assert.equal(out.created, '2026-07-09');
  assert.equal(out.github_user, 'realuser');
  assert.equal(out.tier, 'free');
  assert.equal(out.origin, 'self-registered');
  assert.equal({}.polluted, undefined);
});

test('esc escapes all five HTML-significant characters', () => {
  assert.equal(esc(`<script>alert("x&y'")</script>`), '&lt;script&gt;alert(&quot;x&amp;y&#39;&quot;)&lt;/script&gt;');
});

test('jsonLd blocks </script> breakout', () => {
  const out = jsonLd({ name: 'x</script><script>alert(1)</script>' });
  assert.ok(!out.includes('</script>'));
  assert.ok(out.includes('\\u003c/script'));
});

test('normalizeUrl canonicalizes for dedup', () => {
  assert.equal(normalizeUrl('HTTPS://Example.COM/Path/'), normalizeUrl('https://example.com/Path'));
  assert.equal(normalizeUrl('https://example.com/x#frag'), normalizeUrl('https://example.com/x'));
  assert.notEqual(normalizeUrl('https://example.com/x?a=1'), normalizeUrl('https://example.com/x'));
});

test('urlError returns null for good URLs', () => {
  assert.equal(urlError('https://example.com', 'url'), null);
  assert.equal(urlError('http://sub.example.co.uk/path?q=1', 'url'), null);
});

test('schemaJson matches the validator contract', () => {
  const s = schemaJson('https://example.com/base');
  assert.equal(s.additionalProperties, false);
  assert.deepEqual(s.required, ['slug', 'name', 'url', 'description', 'category', 'pricing']);
  assert.ok(s.properties.tier.readOnly);
  assert.equal(s.$id, 'https://example.com/base/api/schema.json');
});

test('checkAssetSize validates byte boundaries', () => {
  assert.deepEqual(checkAssetSize(0), { ok: true });
  assert.deepEqual(checkAssetSize(1024), { ok: true });
  assert.deepEqual(checkAssetSize(MAX_ASSET_BYTES), { ok: true });
  assert.equal(checkAssetSize(MAX_ASSET_BYTES + 1).ok, false);
  assert.equal(checkAssetSize(-1).ok, false);
  assert.equal(checkAssetSize('100').ok, false);
  assert.equal(checkAssetSize(NaN).ok, false);
});

test('assertPublishedAssetSizes verifies current repository files', () => {
  const root = new URL('../', import.meta.url).pathname;
  assert.doesNotThrow(() => assertPublishedAssetSizes(root));
});

test('assertPublishedAssetSizes fails locally on synthetic over-limit asset', () => {
  const temp = mkdtempSync(join(tmpdir(), 'asset-test-'));
  try {
    writeFileSync(join(temp, '.assetsignore'), '/ignored\nnode_modules\n');
    mkdirSync(join(temp, 'api'), { recursive: true });
    mkdirSync(join(temp, 'ignored'), { recursive: true });
    writeFileSync(join(temp, 'api', 'oversized.json'), Buffer.alloc(1024));
    writeFileSync(join(temp, 'ignored', 'huge.bin'), Buffer.alloc(2048));
    assert.throws(
      () => assertPublishedAssetSizes(temp, 500),
      /published static asset exceeds 500 bytes limit: api\/oversized\.json/,
    );
    assert.doesNotThrow(() => assertPublishedAssetSizes(temp, 2000));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
