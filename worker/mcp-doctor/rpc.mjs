import { discard, failureReason, mediaType, parseJson, reachedLimit, readText, serverSentData } from './http.mjs';
import { USER_AGENT, VERSION } from './version.mjs';

export const MODERN_VERSION = '2026-07-28';
export const NEWEST_LEGACY_VERSION = '2025-11-25';
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const CLIENT_INFO = { name: 'mcp-doctor', version: VERSION };

function isAnswerTo(id, message) {
  return Boolean(message) && typeof message === 'object' && message.jsonrpc === '2.0' && message.id === id
    && ('result' in message || 'error' in message);
}

function isErrorWithoutId(message) {
  return message?.jsonrpc === '2.0' && Boolean(message.error) && (message.id === null || message.id === undefined);
}

const acceptsAsAnswer = (id, message) => isAnswerTo(id, message) || isErrorWithoutId(message);
const permitsResult = (status) => status >= 200 && status < 300 && status !== 202;

function readableAnswer(status, message) {
  if (!message || !('result' in message) || permitsResult(status)) return { message };
  return { hasMisplacedResult: true, readFailure: 'JSON-RPC result with an HTTP status that clients do not accept' };
}

async function findAnswer(response, id, maxBytes) {
  if (mediaType(response) !== 'text/event-stream') {
    const message = parseJson(await readText(response, maxBytes));
    return acceptsAsAnswer(id, message) ? message : undefined;
  }
  for await (const data of serverSentData(response, maxBytes)) {
    const message = parseJson(data);
    if (acceptsAsAnswer(id, message)) return message;
  }
  return undefined;
}

export function createClient({ url, token, limits, budget, fetchImpl = fetch }) {
  let nextId = 1;
  const authorization = token ? { authorization: `Bearer ${token}` } : {};
  const send = (method, headers, body) => fetchImpl(url, {
    method, body, redirect: 'manual', signal: budget.signal(),
    headers: { 'user-agent': USER_AGENT, ...authorization, ...headers },
  });
  const post = (message, headers) => send('POST', {
    'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers,
  }, JSON.stringify(message));

  async function request(method, params, headers = {}) {
    const id = nextId++;
    const budgetEndsFirst = budget.endsBeforeRequestLimit();
    try {
      const response = await post({ jsonrpc: '2.0', id, method, params }, headers);
      const outcome = { status: response.status, headers: response.headers, type: mediaType(response) };
      const isRedirect = response.status >= 300 && response.status < 400;
      if (isRedirect) {
        await discard(response);
        return outcome;
      }
      try {
        return { ...outcome, ...readableAnswer(response.status, await findAnswer(response, id, limits.bodyBytes)) };
      } catch (error) {
        return { ...outcome, readFailure: failureReason(error), limit: reachedLimit(error, budgetEndsFirst) };
      }
    } catch (error) {
      return { failure: failureReason(error), limit: reachedLimit(error, budgetEndsFirst) };
    }
  }

  async function statusOnly(action) {
    const budgetEndsFirst = budget.endsBeforeRequestLimit();
    try {
      const response = await action();
      const outcome = { status: response.status, headers: response.headers, type: mediaType(response) };
      await discard(response);
      return outcome;
    } catch (error) {
      return { failure: failureReason(error), limit: reachedLimit(error, budgetEndsFirst) };
    }
  }

  return {
    initialize: () => request('initialize', {
      protocolVersion: NEWEST_LEGACY_VERSION, capabilities: {}, clientInfo: CLIENT_INFO,
    }),
    legacyRequest: (method, params, session) => request(method, params, session),
    modernRequest: (method, params = {}) => request(method, {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
        'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    }, { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': method }),
    confirmInitialized: (session) => statusOnly(() => post({ jsonrpc: '2.0', method: 'notifications/initialized' }, session)),
    endSession: (session) => statusOnly(() => send('DELETE', session)),
    lookAtPage: () => statusOnly(() => send('GET', { accept: 'text/html, text/event-stream;q=0.9, */*;q=0.5' })),
  };
}
