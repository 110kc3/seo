import { urlError } from './validate.mjs';

const PROBE_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 5;
const METHOD_KEEPING_REDIRECTS = new Set([301, 307, 308]);
const CLIENT_NAME = 'ai-product-index-registry';
const DOCUMENT_HOSTS = new Set([
  'github.com', 'www.github.com', 'gist.github.com', 'raw.githubusercontent.com',
  'gitlab.com', 'www.gitlab.com', 'bitbucket.org', 'codeberg.org',
  'npmjs.com', 'www.npmjs.com',
]);
const GITLAB_API = /^https?:\/\/(www\.)?gitlab\.com\/api\//i;
const MCP_TYPES = new Set(['application/json', 'text/event-stream']);
const PAGE_TYPES = new Set(['text/html', 'text/markdown', 'application/xhtml+xml']);
const FILE_TYPES = new Set([...PAGE_TYPES, 'text/plain', 'application/json']);

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: CLIENT_NAME, version: '1.0.0' },
  },
});

async function responseShape(fetchImpl, url, init) {
  let target = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetchImpl(target, { ...init, redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    await response.body?.cancel().catch(() => {});
    const location = response.headers.get('location');
    if (!METHOD_KEEPING_REDIRECTS.has(response.status) || !location) {
      const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      return { status: response.status, type };
    }
    target = new URL(location, target).href;
    const unsafe = urlError(target, 'redirect');
    if (unsafe) throw new Error(unsafe);
  }
  throw new Error('too many redirects');
}

function isDocumentHost(url) {
  return DOCUMENT_HOSTS.has(new URL(url).hostname) && !GITLAB_API.test(url);
}

function documentTypesAfter({ status, type }) {
  if (status === 405 || (status === 404 && !MCP_TYPES.has(type))) return FILE_TYPES;
  if (status >= 200 && status < 300 && PAGE_TYPES.has(type)) return PAGE_TYPES;
  return null;
}

export async function isMcpPage(url, fetchImpl = fetch) {
  if (isDocumentHost(url)) return true;
  if (!fetchImpl) return false;
  try {
    const handshake = await responseShape(fetchImpl, url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: INITIALIZE,
    });
    const documentTypes = documentTypesAfter(handshake);
    if (!documentTypes) return false;
    const stream = await responseShape(fetchImpl, url, { headers: { accept: 'text/event-stream' } });
    if (stream.type === 'text/event-stream') return false;
    const page = await responseShape(fetchImpl, url, { headers: { accept: 'text/html,*/*' } });
    return page.status >= 200 && page.status < 300 && documentTypes.has(page.type);
  } catch {
    return false;
  }
}

export async function separateMcpDocs(listing, fetchImpl = fetch) {
  const endpoints = listing.machine_endpoints;
  if (!endpoints?.mcp || !(await isMcpPage(endpoints.mcp, fetchImpl))) return { listing, moved: null };
  const { mcp, ...others } = endpoints;
  return {
    listing: { ...listing, machine_endpoints: { ...others, mcp_docs: others.mcp_docs ?? mcp } },
    moved: mcp,
  };
}
