import { createFinding } from './findings.mjs';
import { CheckTimeError, discard, failureReason, parseJson, reachedLimit, readText, untilAborted } from './http.mjs';
import { isObject } from './json.mjs';
import { cleanText, displayUrl } from './text.mjs';
import { USER_AGENT } from './version.mjs';

const WELL_KNOWN = '/.well-known/oauth-protected-resource';
const CHALLENGE_PARAMETER = /(?:^|[\s,])([\w!#$%&'*+.^`|~-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]+))/g;

export function challengeParameter(header, name) {
  for (const [, parameter, quoted, plain] of (header ?? '').matchAll(CHALLENGE_PARAMETER)) {
    if (parameter.toLowerCase() === name) return quoted === undefined ? plain : quoted.replace(/\\(.)/g, '$1');
  }
  return undefined;
}

export const metadataUrlFromChallenge = (header) => challengeParameter(header, 'resource_metadata');

export function wellKnownUrls(target) {
  const { origin, pathname } = new URL(target);
  const path = pathname.replace(/\/$/, '');
  return path ? [`${origin}${WELL_KNOWN}${path}`, `${origin}${WELL_KNOWN}`] : [`${origin}${WELL_KNOWN}`];
}

async function requestMetadata(address, { targetOrigin, limits, budget, fetchImpl, assertSafeUrl }) {
  const signal = budget.signal();
  const url = await untilAborted(assertSafeUrl(address, targetOrigin), signal);
  const response = await fetchImpl(url, {
    redirect: 'manual', signal, headers: { accept: 'application/json', 'user-agent': USER_AGENT },
  });
  const location = response.headers.get('location');
  if (response.status >= 300 && response.status < 400 && location) {
    await discard(response);
    return { redirectUrl: new URL(location, url).href };
  }
  if (response.status !== 200) {
    await discard(response);
    throw new Error(`HTTP ${response.status}`);
  }
  const document = parseJson(await readText(response, limits.bodyBytes));
  if (!isObject(document)) throw new Error('response is not a JSON object');
  return { document };
}

async function requestMetadataInTime(address, context) {
  const budgetEndsFirst = context.budget.endsBeforeRequestLimit();
  try {
    return await requestMetadata(address, context);
  } catch (error) {
    throw reachedLimit(error, budgetEndsFirst) === 'total-time' ? new CheckTimeError() : error;
  }
}

async function fetchMetadata(startUrl, context) {
  let next = startUrl;
  for (let hop = 0; hop <= context.limits.metadataRedirects; hop++) {
    const { document, redirectUrl } = await requestMetadataInTime(next, context);
    if (document) return document;
    next = redirectUrl;
  }
  throw new Error('too many redirects');
}

const directoryPath = ({ pathname }) => pathname.endsWith('/') ? pathname : `${pathname}/`;

export function resourceCoversTarget(resource, target) {
  if (typeof resource !== 'string' || !URL.canParse(resource)) return false;
  const [covering, covered] = [new URL(resource), new URL(target)];
  return covering.origin === covered.origin && directoryPath(covered).startsWith(directoryPath(covering));
}

function inspectMetadata(document, target, clean) {
  const servers = document.authorization_servers;
  const findings = [];
  if (!Array.isArray(servers) || !servers.some((server) => typeof server === 'string' && URL.canParse(server))) {
    findings.push(createFinding('auth-servers-missing'));
  }
  if (!resourceCoversTarget(document.resource, target)) {
    findings.push(createFinding('auth-resource-mismatch', `resource: ${displayUrl(document.resource, { clean })}`));
  }
  return findings;
}

const uncheckedMetadata = () => createFinding('check-incomplete', 'the OAuth protected resource metadata was not checked');

function explain(error) {
  const reason = failureReason(error);
  return reason === 'network error' && error.message ? error.message : reason;
}

export async function inspectAuthorization({ url, challenge, limits, budget, fetchImpl, assertSafeUrl, clean = cleanText }) {
  const context = { targetOrigin: new URL(url).origin, limits, budget, fetchImpl, assertSafeUrl };
  const advertised = metadataUrlFromChallenge(challenge);
  if (advertised !== undefined) {
    try {
      return inspectMetadata(await fetchMetadata(advertised, context), url, clean);
    } catch (error) {
      if (error instanceof CheckTimeError) return [uncheckedMetadata()];
      return [createFinding('auth-metadata-broken', `${displayUrl(advertised, { clean })}: ${clean(explain(error))}`)];
    }
  }
  for (const candidate of wellKnownUrls(url)) {
    try {
      return inspectMetadata(await fetchMetadata(candidate, context), url, clean);
    } catch (error) {
      if (error instanceof CheckTimeError) return [uncheckedMetadata()];
    }
  }
  return [createFinding('auth-metadata-missing')];
}
