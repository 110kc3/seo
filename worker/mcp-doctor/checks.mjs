import { challengeParameter, inspectAuthorization } from './auth.mjs';
import { createFinding } from './findings.mjs';
import { createBudget, DEFAULT_LIMITS } from './http.mjs';
import { isObject } from './json.mjs';
import { createClient, LEGACY_VERSIONS, MODERN_VERSION } from './rpc.mjs';
import { createCleaner, displayUrl, redact, secretsFor, toText } from './text.mjs';
import { inspectTools, listTools } from './tools.mjs';

const PROTECTED_STATUSES = [401, 402, 403];
const MODERN_ERROR_CODES = [-32020, -32021, -32022];
const MODERN_RESULT_FIELDS = ['resultType', 'ttlMs', 'cacheScope'];
const LIST_TOTAL_FINDINGS = ['tools-size', 'tools-size-large', 'parameters-undescribed-some', 'parameters-undescribed-most'];
const ANSWER_TYPES = ['application/json', 'text/event-stream'];
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;

const isProtected = (outcome) => PROTECTED_STATUSES.includes(outcome?.status);

const hasSuccessStatus = ({ status }) => status >= 200 && status < 300;
const hasClientErrorStatus = (outcome) => outcome?.status >= 400 && outcome.status < 500;

const speaksJsonRpc = (outcome) => Boolean(outcome.message) || outcome.hasMisplacedResult === true;

function describeMissingAnswer({ type, message }) {
  if (message) return 'the JSON-RPC result is not valid';
  return type === 'text/event-stream' ? 'no complete JSON-RPC answer in the event stream' : 'no JSON-RPC answer';
}

function describeOutcome(outcome, clean) {
  if (outcome.failure) return outcome.failure;
  const problem = outcome.message?.error
    ? `JSON-RPC error ${clean(outcome.message.error.code, 20)}: ${clean(outcome.message.error.message, 150)}`
    : outcome.readFailure ?? describeMissingAnswer(outcome);
  return `HTTP ${outcome.status}, ${problem}`;
}

function inspectContentType(outcome, clean) {
  if (!outcome.message || !hasSuccessStatus(outcome)) return [];
  const isAllowed = ANSWER_TYPES.includes(outcome.type);
  return isAllowed ? [] : [createFinding('content-type-wrong', clean(outcome.type) || 'no Content-Type')];
}

function inspectServerInfo(info) {
  const isComplete = typeof info?.name === 'string' && info.name && typeof info?.version === 'string' && info.version;
  return isComplete ? [] : [createFinding('server-info-missing')];
}

function inspectCapabilities(capabilities) {
  return isObject(capabilities) ? [] : [createFinding('capabilities-missing')];
}

function inspectModernFields(result, method) {
  const missing = [
    ['resultType', result.resultType === 'complete'],
    ['ttlMs', Number.isInteger(result.ttlMs) && result.ttlMs >= 0],
    ['cacheScope', ['public', 'private'].includes(result.cacheScope)],
  ].filter(([, isValid]) => !isValid).map(([field]) => field);
  return missing.length ? [createFinding('result-fields-missing', `${method}: ${missing.join(', ')}`)] : [];
}

function explainListFailure({ failedOutcome, pagesRead }, version, clean) {
  const detail = describeOutcome(failedOutcome, clean);
  if (failedOutcome.limit === 'total-time') {
    return createFinding('check-incomplete', `${version}: the tool list was not ${pagesRead ? `completed, pages read: ${pagesRead}` : 'read'}`);
  }
  if (pagesRead > 0) {
    return createFinding(failedOutcome.limit ? 'tools-partial' : 'tools-page-failed', `${version}: pages read: ${pagesRead}. ${detail}`, failedOutcome.limit);
  }
  return createFinding(failedOutcome.limit ? 'tools-list-unread' : 'tools-list-failed', detail, failedOutcome.limit);
}

async function inspectToolList(capabilities, requestPage, version, { limits, clean }) {
  if (isObject(capabilities) && !capabilities.tools) return { findings: [createFinding('tools-not-offered')] };
  const contentTypeFindings = [];
  const inspectedPage = async (params) => {
    const page = await requestPage(params);
    contentTypeFindings.push(...inspectContentType(page, clean));
    return page;
  };
  const list = await listTools(inspectedPage, limits);
  const { failedOutcome, pagesRead, tools } = list;
  const isBlocked = isProtected(failedOutcome);
  const failures = failedOutcome && !isBlocked ? [explainListFailure(list, version, clean)] : [];
  const hasTools = !failedOutcome || pagesRead > 0;
  return {
    pagesRead, failedOutcome,
    ...(isBlocked ? { blockedBy: failedOutcome } : {}),
    ...(hasTools ? { toolCount: tools.length, isPartial: Boolean(failedOutcome || list.isTruncated) } : {}),
    findings: [...contentTypeFindings, ...failures, ...list.findings, ...(hasTools ? inspectTools(tools, clean) : [])],
  };
}

async function inspectSessionEnd(client, session, canListTools) {
  const ending = await client.endSession(session);
  if (ending.limit === 'total-time') return [createFinding('check-incomplete', 'the session was not ended')];
  if (ending.failure || ending.status >= 500) {
    return [createFinding('session-delete-failed', ending.failure ?? `HTTP ${ending.status}`)];
  }
  const wasDeleted = ending.status >= 200 && ending.status < 300;
  if (!wasDeleted || !canListTools) return [];
  const afterwards = await client.legacyRequest('tools/list', {}, session);
  if (afterwards.limit === 'total-time') return [createFinding('check-incomplete', 'the end of the session was not checked')];
  return afterwards.message?.result ? [createFinding('session-still-answers')] : [];
}

function inspectConfirmation(confirmation) {
  if (confirmation.limit === 'total-time') return [createFinding('check-incomplete', 'notifications/initialized was not checked')];
  const wasAccepted = confirmation.status >= 200 && confirmation.status < 300;
  if (!wasAccepted) return [createFinding('initialized-rejected', confirmation.failure ?? `HTTP ${confirmation.status}`)];
  return confirmation.status === 202 ? [] : [createFinding('initialized-status', `HTTP ${confirmation.status}`)];
}

function combineConfirmationAndList(confirmation, list) {
  const needsAccess = isProtected(confirmation) && list.toolCount === undefined && hasClientErrorStatus(list.failedOutcome);
  if (!needsAccess) return { ...list, findings: [...inspectConfirmation(confirmation), ...list.findings] };
  return {
    pagesRead: 0,
    blockedBy: list.blockedBy ?? confirmation,
    findings: list.findings.filter(({ id }) => id !== 'tools-list-failed'),
  };
}

async function checkLegacy(client, outcome, context) {
  const { clean } = context;
  const { protocolVersion, capabilities, serverInfo } = outcome.message.result;
  const findings = [
    ...inspectCapabilities(capabilities), ...inspectServerInfo(serverInfo),
  ];
  const isKnownVersion = LEGACY_VERSIONS.includes(protocolVersion);
  if (!isKnownVersion) findings.push(createFinding('protocol-version-invalid', clean(protocolVersion)));
  const sessionId = outcome.headers.get('mcp-session-id');
  const hasUsableSession = sessionId !== null && VISIBLE_ASCII.test(sessionId);
  if (sessionId !== null && !hasUsableSession) findings.push(createFinding('session-id-invalid'));
  const session = {
    ...(isKnownVersion ? { 'mcp-protocol-version': protocolVersion } : {}),
    ...(hasUsableSession ? { 'mcp-session-id': sessionId } : {}),
  };
  const confirmation = await client.confirmInitialized(session);
  const list = combineConfirmationAndList(confirmation,
    await inspectToolList(capabilities, (params) => client.legacyRequest('tools/list', params, session), clean(protocolVersion, 40), context));
  const sessionFindings = hasUsableSession ? await inspectSessionEnd(client, session, list.toolCount !== undefined) : [];
  return { ...list, version: protocolVersion, serverInfo, findings: [...findings, ...list.findings, ...sessionFindings] };
}

async function inspectModernToolList(capabilities, requestPage, context) {
  let firstPageFindings;
  const inspectedPage = async (params) => {
    const page = await requestPage(params);
    if (page.message?.result) firstPageFindings ??= inspectModernFields(page.message.result, 'tools/list');
    return page;
  };
  const list = await inspectToolList(capabilities, inspectedPage, MODERN_VERSION, context);
  return { ...list, findings: [...(firstPageFindings ?? []), ...list.findings] };
}

async function checkModern(client, outcome, context) {
  const result = outcome.message.result;
  const serverInfo = result._meta?.['io.modelcontextprotocol/serverInfo'];
  const list = await inspectModernToolList(result.capabilities, (params) => client.modernRequest('tools/list', params), context);
  return {
    ...list, version: MODERN_VERSION, serverInfo,
    findings: [
      ...inspectCapabilities(result.capabilities), ...inspectServerInfo(serverInfo),
      ...inspectModernFields(result, 'server/discover'), ...list.findings,
    ],
  };
}

const hasModernFields = (result) => MODERN_RESULT_FIELDS.some((field) => result[field] !== undefined);
const answersWithModernError = (outcome) => MODERN_ERROR_CODES.includes(outcome.message?.error?.code);

function mayBeModernWithoutDiscover(discovery, initialization) {
  if (discovery.failure || isProtected(discovery)) return false;
  const refusesModernVersion = Array.isArray(discovery.message?.result?.supportedVersions);
  return !refusesModernVersion && (speaksJsonRpc(discovery) || answersWithModernError(initialization));
}

async function probeModernWithoutDiscover(client, { discovery, initialization }, context) {
  const firstPage = await client.modernRequest('tools/list');
  if (isProtected(firstPage)) return { blockedProbe: firstPage };
  const result = firstPage.message?.result;
  const isModern = Array.isArray(result?.tools) && (hasModernFields(result) || answersWithModernError(initialization));
  if (!isModern) return {};
  const requestPage = (params) => params.cursor === undefined ? firstPage : client.modernRequest('tools/list', params);
  const list = await inspectModernToolList(undefined, requestPage, context);
  const discoverFinding = createFinding('discover-missing', describeOutcome(discovery, context.clean));
  return { modern: { ...list, version: MODERN_VERSION, findings: [discoverFinding, ...list.findings] } };
}

function supportsModern(outcome) {
  const versions = outcome.message?.result?.supportedVersions;
  return Array.isArray(versions) && versions.includes(MODERN_VERSION);
}

function mergeFindings(groups) {
  const unique = new Map(groups.flat().map((finding) => [`${finding.id}|${finding.detail ?? ''}`, finding]));
  return [...unique.values()];
}

function explainRefusedToken({ status, headers }, hasTools) {
  const detail = `HTTP ${status}${hasTools ? '' : ', tools were not checked'}`;
  const reason = challengeParameter(headers.get('www-authenticate'), 'error');
  if (reason === 'insufficient_scope') return createFinding('token-scope-insufficient', detail);
  const isTokenFault = status === 401 || reason === 'invalid_token';
  return createFinding(isTokenFault ? 'token-rejected' : 'token-access-refused', detail);
}

const inspectChallenge = (outcome, context) =>
  inspectAuthorization({ ...context, challenge: outcome.headers.get('www-authenticate') });

async function explainProtection(outcome, context) {
  if (outcome.status === 402) return [createFinding('payment-required')];
  if (context.token) return [explainRefusedToken(outcome, false)];
  if (outcome.status === 403) return [createFinding('access-refused')];
  return [createFinding('login-required'), ...await inspectChallenge(outcome, context)];
}

async function explainPartialAccess(blockedLists, context) {
  const { blockedBy } = blockedLists[0];
  const partial = blockedLists.map(({ version, blockedBy: { status }, pagesRead }) =>
    createFinding('tools-access-partial', `${context.clean(version, 40)}: HTTP ${status}, pages read: ${pagesRead}`));
  if (blockedBy.status === 402) return partial;
  if (context.token) return [...partial, explainRefusedToken(blockedBy, true)];
  return blockedBy.status === 401 ? [...partial, ...await inspectChallenge(blockedBy, context)] : partial;
}

async function inspectRefusedPage(client, outcome, clean) {
  const isPlainRefusal = outcome.status === 403 && !speaksJsonRpc(outcome) && !outcome.headers.get('www-authenticate');
  if (!isPlainRefusal) return [];
  const page = await client.lookAtPage();
  const isDocument = page.status === 200 && page.type.startsWith('text/') && page.type !== 'text/event-stream';
  return isDocument ? [createFinding('page-behind-refusal', clean(page.type))] : [];
}

function isUnfinishedAnswer(outcome) {
  const stoppedByTime = ['request-time', 'total-time'].includes(outcome.limit);
  return stoppedByTime && hasSuccessStatus(outcome) && ANSWER_TYPES.includes(outcome.type);
}

async function explainFailure(client, outcomes, { url, clean }) {
  if (outcomes.every(({ failure }) => failure)) {
    return { status: 'unreachable', findings: [createFinding('unreachable', outcomes.at(-1).failure)] };
  }
  const redirect = outcomes.find(({ status }) => status >= 300 && status < 400);
  if (redirect) {
    const location = redirect.headers.get('location');
    const detail = `HTTP ${redirect.status}${location ? ` to ${displayUrl(location, { base: url, clean })}` : ''}`;
    return { status: 'redirect', findings: [createFinding('redirect', detail)] };
  }
  const lastOutcome = outcomes.at(-1);
  const unfinished = outcomes.findLast(isUnfinishedAnswer);
  const hasClearFailure = lastOutcome.status >= 500 || outcomes.some(speaksJsonRpc);
  if (!hasClearFailure) {
    const page = await client.lookAtPage();
    if (page.status === 200 && page.type === 'text/event-stream') {
      return { status: 'unsupported-transport', findings: [createFinding('http-sse-only')] };
    }
    if (page.status === 200 && !unfinished) return { status: 'page', findings: [createFinding('not-an-endpoint', clean(page.type))] };
  }
  if (unfinished && (!hasClearFailure || unfinished === lastOutcome)) {
    return { status: 'broken', findings: [createFinding('handshake-too-slow', describeOutcome(unfinished, clean))] };
  }
  return { status: 'broken', findings: [createFinding('handshake-failed', describeOutcome(lastOutcome, clean))] };
}

function summarizeServer(working, clean) {
  const info = working.map(({ serverInfo }) => serverInfo).find((candidate) => typeof candidate?.name === 'string');
  return info ? { server: clean(`${info.name} ${toText(info.version)}`, 120) } : {};
}

const hasCompleteList = ({ toolCount, isPartial }) => toolCount !== undefined && !isPartial;

function findingsWithoutPartialTotals(working) {
  const isAnyComplete = working.some(hasCompleteList);
  return working.flatMap(({ isPartial, findings }) =>
    isPartial && isAnyComplete ? findings.filter(({ id }) => !LIST_TOTAL_FINDINGS.includes(id)) : findings);
}

function summarizeTools(working) {
  const counted = working.find(hasCompleteList) ?? working.find(({ toolCount }) => toolCount !== undefined);
  return counted ? { toolCount: counted.toolCount } : {};
}

async function checkGenerations(client, context) {
  const discovery = await client.modernRequest('server/discover');
  const initialization = await client.initialize();
  const isLegacy = isObject(initialization.message?.result) && typeof initialization.message.result.protocolVersion === 'string';
  const { modern, blockedProbe } = supportsModern(discovery)
    ? { modern: await checkModern(client, discovery, context) }
    : mayBeModernWithoutDiscover(discovery, initialization)
      ? await probeModernWithoutDiscover(client, { discovery, initialization }, context) : {};
  const legacy = isLegacy ? await checkLegacy(client, initialization, context) : undefined;
  return { modern, legacy, handshakes: [discovery, initialization], blockedProbe };
}

async function runChecks(context) {
  const client = createClient(context);
  const { clean } = context;
  const { modern, legacy, handshakes, blockedProbe } = await checkGenerations(client, context);
  const working = [modern, legacy].filter(Boolean);
  const blockedAtStart = working.length ? undefined : [...handshakes, blockedProbe].find(isProtected);
  const blockedLists = working.filter(({ blockedBy }) => blockedBy);
  const blocked = blockedLists[0]?.blockedBy ?? blockedAtStart;
  const hasTools = working.some(({ toolCount }) => toolCount !== undefined);
  if (!working.length && !blocked) return explainFailure(client, handshakes, context);

  const eraFindings = working.length === 1 ? [createFinding(modern ? 'modern-only' : 'older-revision')] : [];
  return {
    status: blocked && !hasTools ? 'protected' : 'working',
    protocolVersions: working.map(({ version }) => clean(version, 40)),
    ...summarizeServer(working, clean),
    ...summarizeTools(working),
    findings: mergeFindings([
      working.length ? handshakes.flatMap((outcome) => inspectContentType(outcome, clean)) : [],
      findingsWithoutPartialTotals(working), eraFindings,
      blocked ? await (hasTools ? explainPartialAccess(blockedLists, context) : explainProtection(blocked, context)) : [],
      blockedAtStart ? await inspectRefusedPage(client, blockedAtStart, clean) : [],
    ]),
  };
}

function hideSecrets(report, secrets) {
  return {
    ...report,
    protocolVersions: report.protocolVersions.map((version) => redact(version, secrets)),
    ...(report.server ? { server: redact(report.server, secrets) } : {}),
    findings: report.findings.map((finding) =>
      finding.detail ? { ...finding, detail: redact(finding.detail, secrets) } : finding),
  };
}

export async function checkServer({ url, token, limits: overrides, fetchImpl = fetch, assertSafeUrl }) {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  const budget = createBudget(limits);
  const secrets = secretsFor(url, token);
  const clean = createCleaner(secrets);
  const result = await runChecks({ url, token, limits, budget, fetchImpl, assertSafeUrl, clean });
  return hideSecrets({ url: displayUrl(url, { clean }), protocolVersions: [], ...result }, secrets);
}
