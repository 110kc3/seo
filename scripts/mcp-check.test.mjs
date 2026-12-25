import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import cfg from '../site.config.json' with { type: 'json' };
import worker from '../worker/index.js';
import { classifyPath } from '../worker/classify.js';
import {
  clientKey, guardedFetch, handleMcpCheck, ISOLATE_LIMITS, MAX_OUTBOUND_REQUESTS, overIsolateLimit, publicTarget, TargetError,
} from '../worker/mcp-check.js';
import { mcpDoctorPage } from './mcp-doctor-page.mjs';

const ENDPOINT = `${cfg.base}/api/mcp-check`;
const allow = { limit: async () => ({ success: true }) };
const deny = { limit: async () => ({ success: false }) };
const openLimits = { MCP_CHECK_CLIENT_LIMIT: allow, MCP_CHECK_TARGET_LIMIT: allow, MCP_CHECK_TOTAL_LIMIT: allow };
let nextClient = 1;

const post = (body, headers = {}) => new Request(ENDPOINT, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'cf-connecting-ip': `198.51.100.${nextClient++}`, ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

const reply = (id, result) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { headers: { 'content-type': 'application/json' } });

function fakeServer(requests = []) {
  return async (url, init) => {
    requests.push({ url, init });
    const message = JSON.parse(init.body ?? '{}');
    if (message.method === 'initialize') {
      return reply(message.id, { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'demo', version: '1' } });
    }
    if (message.method === 'tools/list') return reply(message.id, { tools: [{ name: 'look', description: 'Look.', inputSchema: { type: 'object' } }] });
    return new Response(null, { status: message.id ? 404 : 202 });
  };
}

const refuseOwn = async () => assert.fail('the own MCP handler must not run');
const check = (request, { env = openLimits, fetchImpl = fakeServer(), ownMcp = refuseOwn } = {}) =>
  handleMcpCheck(request, env, { cfg, fetchImpl, ownMcp });

test('a public server gets a report, and no tool is called', async () => {
  const requests = [];
  const response = await check(post({ url: 'https://demo.example.com/mcp' }), { fetchImpl: fakeServer(requests) });
  const report = await response.json();
  assert.equal(response.status, 200);
  assert.equal(report.status, 'working');
  assert.equal(report.toolCount, 1);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  for (const { init } of requests) {
    assert.doesNotMatch(init.body ?? '', /tools\/call/);
    assert.equal(init.redirect, 'manual');
    assert.match(init.headers.get('user-agent'), /^mcp-doctor\/.*mcp-doctor\.html/);
  }
});

test('addresses that are not public HTTPS names are refused before a request', async () => {
  const refused = [
    'http://example.com/mcp', 'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f.1/', 'https://[::1]/', 'https://[::ffff:10.0.0.1]/',
    'https://localhost/', 'https://a.localhost/', 'https://printer.local/', 'https://db.internal/', 'https://router.lan/', 'https://intranet/',
    'https://example.com:8443/', 'https://user:pass@example.com/', 'https://example.com./', 'ftp://example.com/', 'not a url', '', null, 5, {},
    `https://example.com/${'a'.repeat(2048)}`,
  ];
  for (const url of refused) {
    const response = await check(post({ url }), { fetchImpl: () => assert.fail(`request sent for ${url}`) });
    assert.equal(response.status, 400, String(url));
  }
  assert.equal(publicTarget('https://example.com:443/mcp#part').href, 'https://example.com/mcp');
});

test('on this site only the MCP endpoint can be checked, without a network request', async () => {
  for (const url of [`${cfg.base}/api/score?url=https://example.com`, `${cfg.base}/mcp?a=1`, 'https://percall.dev/mcp', ENDPOINT]) {
    assert.equal((await check(post({ url }))).status, 400, url);
  }
  const response = await worker.fetch(post({ url: `${cfg.base}/mcp` }), openLimits, { waitUntil() {} });
  const report = await response.json();
  assert.equal(report.status, 'working');
  assert.ok(report.toolCount > 0);
  assert.equal(report.counts.error, 0);
});

test('the server cannot send the check to a private address or to this site', async () => {
  for (const metadata of ['https://169.254.169.254/latest', 'https://metadata.google.internal/', 'http://example.org/', ENDPOINT, `${cfg.base}/api/audit`]) {
    const hosts = [];
    const fetchImpl = async (url) => {
      hosts.push(new URL(url).hostname);
      return new Response('', { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${metadata}"` } });
    };
    const report = await (await check(post({ url: 'https://locked.example.com/mcp' }), { fetchImpl })).json();
    assert.equal(report.status, 'protected');
    assert.ok(report.findings.some(({ id }) => id === 'auth-metadata-broken'), metadata);
    assert.deepEqual([...new Set(hosts)], ['locked.example.com'], metadata);
  }
});

test('a metadata redirect to a private name is refused', async () => {
  const hosts = [];
  const fetchImpl = async (url) => {
    const { hostname } = new URL(url);
    hosts.push(hostname);
    return hostname === 'login.example.org'
      ? new Response(null, { status: 302, headers: { location: 'https://db.internal/' } })
      : new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://login.example.org/meta"' } });
  };
  const report = await (await check(post({ url: 'https://hop.example.com/mcp' }), { fetchImpl })).json();
  assert.ok(report.findings.some(({ id }) => id === 'auth-metadata-broken'));
  assert.ok(hosts.includes('login.example.org'));
  assert.ok(!hosts.includes('db.internal'));
});

test('one check sends a limited number of requests', async () => {
  let sent = 0;
  const guarded = guardedFetch({ cfg, ownMcp: refuseOwn, fetchImpl: async () => { sent++; return new Response(); } });
  for (let index = 0; index < MAX_OUTBOUND_REQUESTS; index++) await guarded('https://example.com/', {});
  await assert.rejects(guarded('https://example.com/', {}), /too many requests/);
  assert.equal(sent, MAX_OUTBOUND_REQUESTS);
  await assert.rejects(guardedFetch({ cfg, ownMcp: refuseOwn, fetchImpl: refuseOwn })('https://10.0.0.1/', {}), TargetError);
});

test('each limit refuses with 429, and missing limits close the check', async () => {
  const forbidden = () => assert.fail('no request is permitted');
  for (const [binding, code] of [['CLIENT', 'client'], ['TARGET', 'target'], ['TOTAL', 'total']]) {
    const env = { ...openLimits, [`MCP_CHECK_${binding}_LIMIT`]: deny };
    const response = await check(post({ url: 'https://limits.example.com/mcp' }), { env, fetchImpl: forbidden });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '60');
    assert.equal((await response.json()).code, `${code}_rate_limited`);
  }
  assert.equal((await check(post({ url: 'https://limits.example.com/mcp' }), { env: {}, fetchImpl: forbidden })).status, 503);
  const broken = { limit: async () => { throw new Error('down'); } };
  const failed = await check(post({ url: 'https://limits.example.com/mcp' }), { env: { ...openLimits, MCP_CHECK_TOTAL_LIMIT: broken }, fetchImpl: forbidden });
  assert.equal(failed.status, 500);
});

test('the limits also hold if Cloudflare accepts every request', async () => {
  const statuses = [];
  for (let index = 0; index <= ISOLATE_LIMITS.client; index++) {
    const request = post({ url: `https://many${index}.example.com/mcp` }, { 'cf-connecting-ip': '203.0.113.9' });
    statuses.push((await check(request)).status);
  }
  assert.deepEqual(statuses, [...Array(ISOLATE_LIMITS.client).fill(200), 429]);
  const later = Date.now() + 120_000;
  assert.equal(overIsolateLimit('client', '203.0.113.9', later), false);
});

test('the Worker limits are the configured limits', async () => {
  const wrangler = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8');
  for (const [scope, limit] of Object.entries(ISOLATE_LIMITS)) {
    const block = wrangler.split('[[ratelimits]]').find((text) => text.includes(`MCP_CHECK_${scope.toUpperCase()}_LIMIT`));
    assert.match(block, new RegExp(`simple = \\{ limit = ${limit}, period = 60 \\}`));
  }
});

test('all addresses of one IPv6 network share a limit', () => {
  assert.equal(clientKey('2001:0db8:1:2:aaaa::1'), clientKey('2001:db8:1:2:bbbb:cccc:dddd:eeee'));
  assert.notEqual(clientKey('2001:db8:1:2::1'), clientKey('2001:db8:1:3::1'));
  assert.equal(clientKey('2001:db8::1'), '2001:db8:0:0');
  assert.equal(clientKey('203.0.113.7'), '203.0.113.7');
  assert.equal(clientKey(null), 'unknown');
});

test('other websites cannot start a check, and bad bodies are refused', async () => {
  assert.equal((await check(new Request(ENDPOINT))).status, 405);
  assert.equal((await check(post({ url: 'https://a.example.com' }, { 'content-type': 'text/plain' }))).status, 415);
  const good = await check(post({ url: 'https://cors.example.com/mcp' }, { origin: 'https://elsewhere.example' }));
  assert.equal(good.headers.get('access-control-allow-origin'), null);
  for (const body of ['', '{', 'null', '[]', `{"url":"${'a'.repeat(5000)}"}`]) assert.equal((await check(post(body))).status, 400, body.slice(0, 10));
});

test('a secret in the URL is not in the report or the log', async (context) => {
  const logged = context.mock.method(console, 'error', () => {});
  const url = 'https://key.example.com/mcp?key=s3cretvalue';
  const echo = async (address, init) => new Response(`failed ${address}`, { status: init.method === 'GET' ? 200 : 500 });
  assert.doesNotMatch(await (await check(post({ url }), { fetchImpl: echo })).text(), /s3cretvalue/);
  const broken = { ...openLimits, MCP_CHECK_TOTAL_LIMIT: { limit: async () => { throw new Error(url); } } };
  assert.doesNotMatch(await (await check(post({ url }), { env: broken })).text(), /s3cretvalue/);
  assert.equal(logged.mock.callCount(), 1);
  assert.doesNotMatch(String(logged.mock.calls[0].arguments), /s3cretvalue/);
});

test('fixes in the report agree with this page', async () => {
  const fetchImpl = async () => new Response('', { status: 401 });
  const report = await (await check(post({ url: 'https://login.example.com/mcp' }), { fetchImpl })).json();
  assert.match(report.findings.find(({ id }) => id === 'login-required').remedy, /accepts no tokens/);
});

test('the copied check is identical to the recorded release', async () => {
  const folder = new URL('../worker/mcp-doctor/', import.meta.url);
  const { sha256, tag, commit } = JSON.parse(await readFile(new URL('source.json', folder), 'utf8'));
  assert.match(tag, /^v\d+\.\d+\.\d+$/);
  assert.match(commit, /^[0-9a-f]{40}$/);
  const copied = (await readdir(folder)).filter((name) => name.endsWith('.mjs')).sort();
  assert.deepEqual(copied, Object.keys(sha256));
  for (const name of copied) {
    assert.equal(createHash('sha256').update(await readFile(new URL(name, folder))).digest('hex'), sha256[name], name);
  }
});

test('the page script is valid and writes no HTML from data', () => {
  const html = mcpDoctorPage({ base: cfg.base });
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script));
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|document\.write/);
  assert.equal(classifyPath('/api/mcp-check'), 'mcp_check');
  assert.equal(classifyPath('/mcp-doctor'), 'mcp_doctor');
});

const findingOf = (report, id) => report.findings.find((finding) => finding.id === id);

test('a host that Cloudflare cannot reach is unreachable, and other server errors are not', async () => {
  for (const [status, reason] of [[521, /refused/], [522, /timed out/], [523, /no route/], [525, /handshake/], [526, /certificate/], [530, /host name/]]) {
    const fetchImpl = async () => new Response(`error code: ${status}`, { status });
    const report = await (await check(post({ url: `https://s${status}.example.com/mcp` }), { fetchImpl })).json();
    assert.equal(report.status, 'unreachable', String(status));
    assert.match(findingOf(report, 'unreachable').detail, reason);
  }
  for (const status of [500, 502, 520, 524]) {
    const fetchImpl = async () => new Response('', { status });
    const report = await (await check(post({ url: `https://s${status}.example.com/mcp` }), { fetchImpl })).json();
    assert.equal(report.status, 'broken', String(status));
  }
});

function serverWithTools(listPage) {
  const other = fakeServer();
  return async (url, init) => {
    const message = JSON.parse(init.body ?? '{}');
    return message.method === 'tools/list' && !init.headers.get('mcp-method')
      ? reply(message.id, listPage(Number(message.params.cursor ?? 0))) : other(url, init);
  };
}

const tool = (name, description = 'Look.') => ({ name, description, inputSchema: { type: 'object' } });

test('the lower limits of this page are not errors of the server', async () => {
  const run = async (host, listPage) =>
    (await check(post({ url: `https://${host}.example.com/mcp` }), { fetchImpl: serverWithTools(listPage) })).json();

  const large = await run('large', () => ({ tools: [tool('big', 'x'.repeat(1_200_000))] }));
  assert.equal(large.status, 'working');
  assert.equal(large.counts.error, 0);
  assert.equal(findingOf(large, 'tools-list-unread').severity, 'warning');
  assert.match(findingOf(large, 'tools-list-unread').message, /larger than 1 MB/);

  const pages = await run('pages', (index) => ({ tools: [tool(`t${index}`)], ...(index < 6 ? { nextCursor: String(index + 1) } : {}) }));
  assert.deepEqual([pages.toolCount, pages.counts.error, pages.counts.warning], [5, 0, 0]);
  assert.match(findingOf(pages, 'tools-truncated').message, /at most 5 pages/);

  const many = await run('many', (index) => ({ tools: Array.from({ length: 1600 }, (_, item) => tool(`t${index}_${item}`)), nextCursor: String(index + 1) }));
  assert.equal(findingOf(many, 'tools-truncated').severity, 'info');
  assert.match(findingOf(many, 'tools-truncated').message, /3000 tools/);

  const later = await run('later', (index) => ({ tools: [tool(`t${index}`, 'x'.repeat(index * 1_200_000))], nextCursor: String(index + 1) }));
  assert.equal(findingOf(later, 'tools-partial').severity, 'warning');
  assert.match(findingOf(later, 'tools-partial').remedy, /npx/);
});
