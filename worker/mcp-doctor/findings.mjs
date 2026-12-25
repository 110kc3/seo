import { cleanText } from './text.mjs';

export const SEVERITIES = ['error', 'warning', 'info'];

const CATALOG = {
  'unreachable': ['error', 'The server did not answer.', 'Check the host name, TLS certificate and firewall.'],
  'redirect': ['error', 'The URL redirects. The check stopped here.', 'Publish the final MCP URL.'],
  'not-an-endpoint': ['error', 'The URL is a web page or a document, not an MCP server.', 'Publish the MCP endpoint URL. Put the documentation URL in a separate field.'],
  'http-sse-only': ['error', 'The URL seems to use the deprecated HTTP+SSE transport.', 'Support Streamable HTTP at one MCP endpoint.'],
  'handshake-failed': ['error', 'The server did not complete an MCP exchange.', 'Accept a JSON-RPC POST request at this URL.'],
  'handshake-too-slow': ['error', 'The server started an answer, but did not complete it in time.', 'Send the complete JSON-RPC answer in 10 seconds.'],
  'token-rejected': ['error', 'The server refused the supplied token.', 'Use a valid token for this server.'],
  'token-scope-insufficient': ['error', 'The supplied token does not have the necessary scope.', 'Use a token with the scope that the server needs.'],
  'token-access-refused': ['warning', 'The server refused access with HTTP 403. A token was supplied.', 'Check the token permissions, access rules and bot protection.'],
  'page-behind-refusal': ['warning', 'The URL refuses MCP requests, but it shows a web page or a document. It is possibly not an MCP server.', 'Make sure that this is the MCP endpoint URL.'],
  'check-failed': ['error', 'MCP Doctor had an internal error. The check is not complete.', 'Report this problem to the MCP Doctor maintainers.'],
  'check-incomplete': ['warning', 'A time limit of the check ended. Some checks were not done, or their results are partial.', 'Make the server answer faster, or return more tools in each page.'],
  'login-required': ['info', 'The server needs a login. Tools were not checked.', 'Supply a token in MCP_DOCTOR_TOKEN to check the tools.'],
  'access-refused': ['info', 'The server refused access with HTTP 403. Tools were not checked.', 'Check access rules and bot protection.'],
  'payment-required': ['info', 'The server asks for payment. Tools were not checked.', 'No action is necessary if this is intended.'],
  'auth-metadata-missing': ['warning', 'No OAuth protected resource metadata was found.', 'If you use MCP authorization, publish RFC 9728 metadata and name it in WWW-Authenticate.'],
  'auth-metadata-broken': ['error', 'The advertised OAuth protected resource metadata cannot be used.', 'Return a JSON document with HTTP 200 at the advertised URL.'],
  'auth-servers-missing': ['error', 'The protected resource metadata names no authorization server.', 'Add at least one URL to authorization_servers.'],
  'auth-resource-mismatch': ['warning', 'The metadata "resource" value does not cover the MCP URL.', 'Set "resource" to the MCP URL, or to a parent path on the same origin.'],
  'older-revision': ['info', 'The server supports only revisions with an initialize handshake.', 'Plan support for revision 2026-07-28.'],
  'modern-only': ['info', 'The server supports only revisions without an initialize handshake.', 'Older clients cannot connect. Add initialize if you need them.'],
  'discover-missing': ['error', 'The server uses revision 2026-07-28 but does not give a usable answer to server/discover.', 'Implement server/discover and return supportedVersions.'],
  'protocol-version-invalid': ['error', 'The server returned an unknown protocol version.', 'Return a published MCP revision date.'],
  'server-info-missing': ['warning', 'The server did not give its name and version.', 'Return serverInfo with name and version.'],
  'capabilities-missing': ['error', 'The server did not return a capabilities object.', 'Return a capabilities object.'],
  'content-type-wrong': ['error', 'A JSON-RPC response has the wrong Content-Type.', 'Use application/json or text/event-stream.'],
  'result-fields-missing': ['warning', 'A result misses fields that revision 2026-07-28 requires.', 'Return resultType, ttlMs and cacheScope.'],
  'session-id-invalid': ['error', 'The session ID contains characters that are not permitted.', 'Use only visible ASCII characters.'],
  'initialized-rejected': ['error', 'The server rejected notifications/initialized.', 'Accept the notification and return HTTP 202.'],
  'initialized-status': ['warning', 'The server did not return HTTP 202 for notifications/initialized.', 'Return HTTP 202 with no body.'],
  'session-delete-failed': ['warning', 'The server failed to end the session.', 'Return a success status, or HTTP 405 if clients cannot end sessions.'],
  'tools-not-offered': ['info', 'The server does not offer tools.', 'No action is necessary if this is intended.'],
  'tools-list-failed': ['error', 'The server did not return a valid tool list.', 'Return HTTP 200 and a JSON-RPC result with tools as an array.'],
  'tools-list-unread': ['error', 'The tool list was not read, because the answer was too slow or too large.', 'Answer in 10 seconds and with less than 4 MB.'],
  'tools-page-failed': ['error', 'A later page of the tool list failed. The results for this list are partial.', 'Return a valid result for each nextCursor.'],
  'tools-partial': ['warning', 'A later page of the tool list was too slow or too large. The results for this list are partial.', 'Answer faster, or return smaller pages.'],
  'tools-empty': ['warning', 'The server offers tools, but the list is empty.', 'Check that the tools are registered.'],
  'cursor-repeated': ['error', 'The tool list returned the same cursor again.', 'Return a new cursor, or no cursor on the last page.'],
  'tools-truncated': ['warning', 'The tool list is too long. The check stopped, so tool counts and sizes are partial.', 'Offer fewer tools, or return more tools in each page.'],
  'tools-access-partial': ['warning', 'A part of the tool list needs access. The tool results are only from the open part.', 'Use the same access rule for all pages and protocol revisions.'],
  'tool-name-missing': ['error', 'A tool has no name.', 'Give each tool a name.'],
  'tool-name-duplicate': ['error', 'Two tools have the same name.', 'Give each tool a different name.'],
  'tool-name-format': ['warning', 'A tool name does not follow the recommended format.', 'Use 1 to 128 letters, digits, "_", "-" or ".".'],
  'tool-description-missing': ['warning', 'A tool has no description.', 'Describe what the tool does and when to use it.'],
  'tools-size': ['info', 'A client can load all tool definitions into the model context.', 'No action is necessary. Keep definitions short.'],
  'tools-size-large': ['warning', 'The tool definitions are large. They can use much of the model context.', 'Shorten the largest tools, or offer fewer tools.'],
  'parameters-undescribed-some': ['info', 'Some tool parameters have no description.', 'Describe each parameter.'],
  'parameters-undescribed-most': ['warning', 'Most tool parameters have no description.', 'Describe each parameter, so that a model can fill it correctly.'],
  'tool-name-portability': ['warning', 'A tool name is valid in MCP, but some model APIs can refuse it.', 'Use 1 to 64 letters, digits, "_" or "-".'],
  'tool-annotations-missing': ['info', 'A tool has no annotations.', 'Add hints such as readOnlyHint and destructiveHint.'],
  'session-still-answers': ['info', 'The server still answered with a session that was deleted.', 'Return HTTP 404 for a session that has ended.'],
  'tool-schema-invalid': ['error', 'A tool inputSchema is not a valid JSON Schema of type object.', 'Set "type" to "object". If you use "properties", make it an object.'],
};

export function createFinding(id, detail, limit) {
  const [severity, message, remedy] = CATALOG[id];
  return { id, severity, message, remedy, ...(detail ? { detail: cleanText(detail, 300) } : {}), ...(limit ? { limit } : {}) };
}

export const FINDING_IDS = Object.keys(CATALOG);

export function countBySeverity(findings) {
  return Object.fromEntries(SEVERITIES.map((severity) =>
    [severity, findings.filter((finding) => finding.severity === severity).length]));
}

export function reachesThreshold(findings, failOn) {
  return findings.some(({ severity }) => severity === 'error' || (failOn === 'warning' && severity === 'warning'));
}
