const PROBE_TIMEOUT_MS = 8000;
const CODE_HOSTS = new Set(['github.com', 'www.github.com', 'gitlab.com', 'bitbucket.org']);
const PROTECTED_STATUSES = new Set([401, 402, 403]);
const MCP_TYPES = new Set(['application/json', 'text/event-stream']);
const PAGE_TYPES = new Set(['text/html', 'text/markdown', 'application/xhtml+xml']);

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'ai-product-index-registry', version: '1.0.0' },
  },
});

async function responseShape(fetchImpl, url, init) {
  const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  await response.body?.cancel().catch(() => {});
  const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  return { status: response.status, type };
}

function mayBeServer({ status, type }) {
  if (PROTECTED_STATUSES.has(status) || status >= 500) return true;
  if (status === 405) return false;
  return MCP_TYPES.has(type);
}

export async function isMcpPage(url, fetchImpl = fetch) {
  if (CODE_HOSTS.has(new URL(url).hostname)) return true;
  if (!fetchImpl) return false;
  try {
    const handshake = await responseShape(fetchImpl, url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: INITIALIZE,
    });
    if (mayBeServer(handshake)) return false;
    const page = await responseShape(fetchImpl, url, { headers: { accept: 'text/html,*/*' } });
    return page.status < 400 && PAGE_TYPES.has(page.type);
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
