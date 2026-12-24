import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isMcpPage, separateMcpDocs } from './mcp-endpoint.mjs';

const URL_UNDER_TEST = 'https://product.example.com/mcp';
const reply = (status, type) => new Response(status === 204 ? null : 'x', { status, headers: { 'content-type': type } });
const site = ({ post, get }) => async (url, init) => (init.method === 'POST' ? reply(...post) : reply(...get));

const cases = [
  ['a JSON server', { post: [200, 'application/json'], get: [200, 'text/html'] }, false],
  ['an SSE server', { post: [200, 'text/event-stream; charset=utf-8'], get: [405, 'text/plain'] }, false],
  ['a protected server', { post: [401, 'text/html'], get: [200, 'text/html'] }, false],
  ['a server that is down', { post: [503, 'text/html'], get: [200, 'text/html'] }, false],
  ['a server that rejects the handshake in JSON', { post: [400, 'application/json'], get: [200, 'text/html'] }, false],
  ['a page that answers POST with HTML', { post: [200, 'text/html'], get: [200, 'text/html'] }, true],
  ['a page that refuses POST', { post: [405, 'application/json'], get: [200, 'text/html; charset=utf-8'] }, true],
  ['a Markdown document', { post: [405, 'text/markdown'], get: [200, 'text/markdown'] }, true],
  ['a rate-limited server', { post: [429, 'text/plain'], get: [200, 'text/html'] }, false],
  ['a server that rejects the request in text', { post: [400, 'text/plain'], get: [200, 'text/html'] }, false],
  ['a server that refuses the accepted types', { post: [406, 'text/html'], get: [200, 'text/html'] }, false],
  ['a server behind a bot check', { post: [403, 'text/html'], get: [200, 'text/html'] }, false],
  ['a static JSON file', { post: [404, 'text/html'], get: [200, 'application/json'] }, true],
  ['a static text file', { post: [405, 'text/plain'], get: [200, 'text/plain'] }, true],
  ['a missing address', { post: [404, 'text/html'], get: [404, 'text/html'] }, false],
  ['a legacy server without a page', { post: [405, 'text/plain'], get: [200, 'text/event-stream'] }, false],
];

for (const [name, responses, expected] of cases) {
  test(`${name} is ${expected ? '' : 'not '}treated as documentation`, async () => {
    assert.equal(await isMcpPage(URL_UNDER_TEST, site(responses)), expected);
  });
}

test('a repository URL is documentation without a request', async () => {
  const refuse = async () => assert.fail('no request expected');
  assert.equal(await isMcpPage('https://github.com/owner/server', refuse), true);
});

test('package and repository hosts are documentation, but the GitLab API is probed', async () => {
  const refuse = async () => assert.fail('no request expected');
  for (const address of ['https://www.npmjs.com/package/x', 'https://codeberg.org/a/b', 'https://gitlab.com/a/b']) {
    assert.equal(await isMcpPage(address, refuse), true, address);
  }
  const server = site({ post: [401, 'application/json'], get: [200, 'text/html'] });
  assert.equal(await isMcpPage('https://gitlab.com/api/v4/mcp', server), false);
});

test('a legacy SSE server that serves other content by default stays a server', async () => {
  for (const type of ['application/json', 'text/html']) {
    const server = async (url, { method, headers }) => {
      if (method === 'POST') return reply(405, 'text/plain');
      return reply(200, headers.accept.includes('event-stream') ? 'text/event-stream' : type);
    };
    assert.equal(await isMcpPage(URL_UNDER_TEST, server), false, type);
  }
});

const redirectTo = (status, location) => new Response(null, { status, headers: { location } });

test('a login redirect is not documentation', async () => {
  const server = async (url) => (url.endsWith('/login') ? reply(200, 'text/html') : redirectTo(302, '/login'));
  assert.equal(await isMcpPage(URL_UNDER_TEST, server), false);
});

test('a permanent redirect keeps the handshake', async () => {
  const server = async (url, { method }) => {
    if (!url.endsWith('/mcp/')) return redirectTo(301, '/mcp/');
    return method === 'POST' ? reply(200, 'application/json') : reply(200, 'text/html');
  };
  assert.equal(await isMcpPage(URL_UNDER_TEST, server), false);
  const docs = async (url) => (url.endsWith('/mcp/') ? reply(200, 'text/html') : redirectTo(308, '/mcp/'));
  assert.equal(await isMcpPage(URL_UNDER_TEST, docs), true);
});

test('a redirect to a private address is not followed', async () => {
  const requested = [];
  const server = async (url) => { requested.push(url); return redirectTo(307, 'http://169.254.169.254/latest'); };
  assert.equal(await isMcpPage(URL_UNDER_TEST, server), false);
  assert.deepEqual(requested, [URL_UNDER_TEST]);
});

test('a network failure leaves the submitted URL alone', async () => {
  assert.equal(await isMcpPage(URL_UNDER_TEST, async () => { throw new TypeError('fetch failed'); }), false);
});

test('documentation moves to mcp_docs and a given mcp_docs is kept', async () => {
  const page = site({ post: [405, 'text/html'], get: [200, 'text/html'] });
  const moved = await separateMcpDocs({ slug: 'a', machine_endpoints: { mcp: URL_UNDER_TEST, openapi: 'https://x.example/o' } }, page);
  assert.deepEqual(moved.listing.machine_endpoints, { openapi: 'https://x.example/o', mcp_docs: URL_UNDER_TEST });
  assert.equal(moved.moved, URL_UNDER_TEST);
  const kept = await separateMcpDocs({ machine_endpoints: { mcp: URL_UNDER_TEST, mcp_docs: 'https://x.example/docs' } }, page);
  assert.deepEqual(kept.listing.machine_endpoints, { mcp_docs: 'https://x.example/docs' });
});
