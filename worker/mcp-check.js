import { checkServer } from './mcp-doctor/checks.mjs';
import { USER_AGENT as CORE_USER_AGENT } from './mcp-doctor/version.mjs';

export const CHECK_LIMITS = Object.freeze({
  requestMs: 10_000,
  totalMs: 30_000,
  bodyBytes: 1_000_000,
  toolPages: 5,
  toolCount: 3_000,
  toolBytes: 1_500_000,
});
export const MAX_OUTBOUND_REQUESTS = 40;
export const ISOLATE_LIMITS = Object.freeze({ client: 5, target: 6, total: 60 });
const LIMITER_BINDINGS = { client: 'MCP_CHECK_CLIENT_LIMIT', target: 'MCP_CHECK_TARGET_LIMIT', total: 'MCP_CHECK_TOTAL_LIMIT' };
const WINDOW_MS = 60_000;
const MAX_BODY_BYTES = 4 * 1024;
const MAX_URL_LENGTH = 2_048;
const USER_AGENT = `${CORE_USER_AGENT} (+https://index.percall.dev/mcp-doctor.html)`;
const CLI_COMMAND = 'npx github:110kc3/mcp-doctor <url>';
const PRIVATE_NAME = /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|private|test|invalid|onion|arpa)$/;
const FULL_LIST_REMEDY = `For the full list, run: ${CLI_COMMAND}`;
const UNREACHABLE_STATUSES = {
  521: 'the server refused the connection',
  522: 'the connection timed out',
  523: 'there is no route to the server',
  525: 'the TLS handshake failed',
  526: 'the TLS certificate is not valid',
  530: 'the host name does not resolve to a public server, or the server is offline',
};
const HOSTED_FINDINGS = {
  'login-required': { remedy: `This page accepts no tokens. To check the tools, run: MCP_DOCTOR_TOKEN=<token> ${CLI_COMMAND}` },
};
const HOSTED_LIMIT_FINDINGS = {
  'tools-list-unread': {
    size: { severity: 'warning', message: 'The answer with the tool list is larger than 1 MB. This page did not read it.', remedy: FULL_LIST_REMEDY },
    'request-time': { message: 'The tool list was not read, because the answer was too slow.', remedy: 'Answer in 10 seconds.' },
  },
  'tools-partial': {
    size: { message: 'A later page of the tool list is larger than 1 MB. This page did not read it, so the results are partial.', remedy: FULL_LIST_REMEDY },
  },
  'tools-truncated': {
    'tool-pages': { severity: 'info', message: `This page reads at most ${CHECK_LIMITS.toolPages} pages of tools. The results are partial.`, remedy: FULL_LIST_REMEDY },
    'tool-count': { severity: 'info', message: `This page stops after ${CHECK_LIMITS.toolCount} tools. The results are partial.`, remedy: FULL_LIST_REMEDY },
    'tool-bytes': { severity: 'info', message: 'This page stops after 1.5 MB of tool definitions. The results are partial.', remedy: FULL_LIST_REMEDY },
  },
};

export class TargetError extends Error {}

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body, null, 2) + '\n', {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
});

const refuse = (status, code, error, headers) => json({ ok: false, code, error }, status, headers);

export function publicTarget(value) {
  if (typeof value !== 'string' || !value.trim()) throw new TargetError('url: required, e.g. {"url": "https://example.com/mcp"}');
  if (value.length > MAX_URL_LENGTH) throw new TargetError(`url: longer than ${MAX_URL_LENGTH} characters`);
  if (!URL.canParse(value)) throw new TargetError('url: not a valid URL');
  const url = new URL(value);
  if (url.protocol !== 'https:') throw new TargetError('url: must use https');
  if (url.username || url.password) throw new TargetError('url: must not contain credentials');
  if (url.port) throw new TargetError('url: must use the standard port 443');
  const isAddress = url.hostname.startsWith('[') || /^[\d.]+$/.test(url.hostname);
  if (isAddress || !url.hostname.includes('.') || url.hostname.endsWith('.') || PRIVATE_NAME.test(url.hostname)) {
    throw new TargetError('url: must have a public host name, not an IP address or a local name');
  }
  url.hash = '';
  return url;
}

function ownHosts(cfg) {
  return new Set([new URL(cfg.base).hostname, ...(cfg.host_aliases ?? []), cfg.router_host].filter(Boolean));
}

function permittedTarget(value, cfg) {
  const url = publicTarget(value);
  const isOwnMcp = url.href === `${cfg.base.replace(/\/+$/, '')}/mcp`;
  if (ownHosts(cfg).has(url.hostname) && !isOwnMcp) throw new TargetError(`url: on this site, only ${cfg.base}/mcp can be checked`);
  return { url, isOwnMcp };
}

async function rejectUnreachable(response) {
  const reason = UNREACHABLE_STATUSES[response.status];
  if (!reason) return response;
  await response.body?.cancel().catch(() => {});
  throw Object.assign(new Error(reason), { code: `${reason} (Cloudflare status ${response.status})` });
}

export function guardedFetch({ cfg, ownMcp, fetchImpl }) {
  let sent = 0;
  return async (address, init) => {
    if (++sent > MAX_OUTBOUND_REQUESTS) throw new Error('too many requests in one check');
    const { url, isOwnMcp } = permittedTarget(String(address), cfg);
    const headers = new Headers(init.headers);
    headers.set('user-agent', USER_AGENT);
    const guarded = { ...init, headers, redirect: 'manual' };
    return isOwnMcp ? ownMcp(new Request(url, guarded)) : rejectUnreachable(await fetchImpl(url.href, guarded));
  };
}

export function clientKey(address) {
  if (!address) return 'unknown';
  if (!address.includes(':')) return address;
  const [head] = address.toLowerCase().split('::');
  const groups = head ? head.split(':') : [];
  return [...groups, '0', '0', '0', '0'].slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':');
}

const isolateCounts = { window: 0, counts: new Map() };

export function overIsolateLimit(scope, key, now = Date.now()) {
  const window = Math.floor(now / WINDOW_MS);
  if (isolateCounts.window !== window) {
    isolateCounts.window = window;
    isolateCounts.counts.clear();
  }
  const name = `${scope}:${key}`;
  const count = (isolateCounts.counts.get(name) ?? 0) + 1;
  isolateCounts.counts.set(name, count);
  return count > ISOLATE_LIMITS[scope];
}

async function reachedLimit(env, keys) {
  for (const [scope, key] of Object.entries(keys)) {
    if (overIsolateLimit(scope, key)) return scope;
    const { success } = await env[LIMITER_BINDINGS[scope]].limit({ key });
    if (!success) return scope;
  }
  return null;
}

const LIMIT_MESSAGES = {
  client: `You started more than ${ISOLATE_LIMITS.client} checks in one minute. Wait one minute.`,
  target: 'This server was checked too often in the last minute. Wait one minute.',
  total: 'Too many checks run at the moment. Wait one minute.',
};

async function readTarget(request, cfg) {
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) throw new TargetError(`body larger than ${MAX_BODY_BYTES} bytes`);
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new TargetError(`body larger than ${MAX_BODY_BYTES} bytes`);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new TargetError('the body is not valid JSON');
  }
  return permittedTarget(body?.url, cfg).url;
}

function hostedReport(report) {
  const findings = report.findings.map((finding) => ({
    ...finding, ...HOSTED_FINDINGS[finding.id], ...HOSTED_LIMIT_FINDINGS[finding.id]?.[finding.limit],
  }));
  const counts = { error: 0, warning: 0, info: 0 };
  for (const { severity } of findings) counts[severity]++;
  return { ...report, findings, counts };
}

export async function handleMcpCheck(request, env, { cfg, ownMcp, fetchImpl = (...args) => fetch(...args) }) {
  if (request.method !== 'POST') {
    return refuse(405, 'method_not_allowed', 'POST a JSON body like {"url": "https://example.com/mcp"}', { allow: 'POST' });
  }
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get('content-type') ?? '')) {
    return refuse(415, 'unsupported_media_type', 'send content-type: application/json');
  }
  let target;
  try {
    target = await readTarget(request, cfg);
  } catch (error) {
    if (!(error instanceof TargetError)) throw error;
    return refuse(400, 'invalid', error.message);
  }
  if (Object.values(LIMITER_BINDINGS).some((binding) => !env[binding])) {
    return refuse(503, 'limits_unavailable', 'The check is not available, because its limits are not configured.');
  }
  try {
    const limited = await reachedLimit(env, {
      client: clientKey(request.headers.get('cf-connecting-ip')), target: target.hostname, total: 'all',
    });
    if (limited) return refuse(429, `${limited}_rate_limited`, LIMIT_MESSAGES[limited], { 'retry-after': '60' });
    const report = await checkServer({
      url: target.href,
      limits: CHECK_LIMITS,
      fetchImpl: guardedFetch({ cfg, ownMcp, fetchImpl }),
      assertSafeUrl: async (address) => permittedTarget(address, cfg).url,
    });
    return json({ ok: true, ...hostedReport(report) });
  } catch (error) {
    console.error(`mcp check failed: ${error?.constructor?.name ?? 'unknown error'}`);
    return refuse(500, 'check_failed', 'The check had an internal error. No result is available.');
  }
}
