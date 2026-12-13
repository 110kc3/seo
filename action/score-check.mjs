const CHECK_SETS = new Set(['v1', 'v2']);
const SERVICE_ERROR_CODES = new Set(['rate_limited']);

export class InputError extends Error {}

function readInput(env, name, fallback = '') {
  const value = env[`INPUT_${name.toUpperCase()}`];
  return value === undefined || value.trim() === '' ? fallback : value.trim();
}

function parseHttpUrl(value, name, { httpsOnly = false } = {}) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new InputError(`${name} must be an absolute URL, got "${value}"`);
  }
  const allowed = httpsOnly ? ['https:'] : ['https:', 'http:'];
  if (!allowed.includes(parsed.protocol)) {
    throw new InputError(`${name} must use ${httpsOnly ? 'https' : 'http or https'}, got "${parsed.protocol}"`);
  }
  return parsed;
}

function parseMinScore(value) {
  if (!/^\d{1,3}$/.test(value) || Number(value) > 100) {
    throw new InputError(`min-score must be a whole number from 0 to 100, got "${value}"`);
  }
  return Number(value);
}

function parseBoolean(value, name) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new InputError(`${name} must be "true" or "false", got "${value}"`);
}

export function parseInputs(env) {
  const url = readInput(env, 'url');
  if (!url) throw new InputError('url is required');
  const checkSet = readInput(env, 'check-set', 'v2');
  if (!CHECK_SETS.has(checkSet)) throw new InputError(`check-set must be v1 or v2, got "${checkSet}"`);
  return {
    url: parseHttpUrl(url, 'url').toString(),
    minScore: parseMinScore(readInput(env, 'min-score', '0')),
    checkSet,
    failOnServiceError: parseBoolean(readInput(env, 'fail-on-service-error', 'false'), 'fail-on-service-error'),
    apiBase: parseHttpUrl(readInput(env, 'api-base', 'https://index.percall.dev'), 'api-base', { httpsOnly: true })
      .toString().replace(/\/+$/, ''),
  };
}

export function scoreRequestUrl({ apiBase, url, checkSet }) {
  return `${apiBase}/api/score?url=${encodeURIComponent(url)}&checks=${checkSet}`;
}

export function checklistUrl(apiBase) {
  return `${apiBase}/checks/`;
}

export function checkGuideUrl(apiBase, checkId) {
  return `${apiBase}/checks/${encodeURIComponent(checkId)}.html`;
}

export function classifyResponse(status, body) {
  if (status === 200 && body?.ok === true && Number.isFinite(body.score)) return { kind: 'scored', result: body };
  const code = body?.code ?? `http_${status}`;
  const message = body?.error ?? body?.errors?.join('; ') ?? `scoring service answered HTTP ${status}`;
  if (code === 'audit_failed' || code === 'invalid') return { kind: 'target_error', code, message };
  if (SERVICE_ERROR_CODES.has(code) || status === 0 || status >= 500 || status === 429) {
    return { kind: 'service_error', code, message };
  }
  return { kind: 'target_error', code, message };
}

export async function requestScore(inputs, fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl(scoreRequestUrl(inputs), {
      headers: { accept: 'application/json', 'user-agent': 'agent-readability-score-action' },
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    return classifyResponse(0, { code: 'network_error', error: `could not reach the scoring service: ${error.message}` });
  }
  const body = await response.json().catch(() => null);
  return classifyResponse(response.status, body);
}

function escapeTableCell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
}

export function renderSummary(result, inputs) {
  const failing = (result.checks ?? []).filter((c) => !c.pass).sort((a, b) => b.weight - a.weight);
  const lines = [
    '## Agent-readability score',
    '',
    `**${escapeTableCell(result.letter)} — ${result.score}/${result.max_score ?? 100}** for ${escapeTableCell(result.url ?? inputs.url)}`,
    `${result.passed} of ${result.total_checks} checks pass (check set ${escapeTableCell(result.check_set ?? inputs.checkSet)}).`,
    '',
  ];
  if (failing.length) {
    lines.push('| Failing check | Weight | How to fix |', '|---|---:|---|');
    for (const check of failing) {
      lines.push(`| ${escapeTableCell(check.label ?? check.id)} | ${check.weight} | [guide](${checkGuideUrl(inputs.apiBase, check.id)}) |`);
    }
    lines.push('');
  } else {
    lines.push('Every check passes.', '');
  }
  lines.push(
    `[Checklist and remedies](${checklistUrl(inputs.apiBase)}) · [Raw score JSON](${scoreRequestUrl(inputs)})`,
    '',
    `> ${escapeTableCell(result.interpretation ?? 'The score measures technical checklist coverage, not AI visibility or referrals.')}`,
    '',
  );
  return lines.join('\n');
}

export function decide(outcome, inputs) {
  if (outcome.kind === 'scored') {
    const { score } = outcome.result;
    return score < inputs.minScore
      ? { exitCode: 1, level: 'error', message: `score ${score} is below min-score ${inputs.minScore}` }
      : { exitCode: 0, level: 'notice', message: `score ${score} (${outcome.result.letter})` };
  }
  if (outcome.kind === 'service_error' && !inputs.failOnServiceError) {
    return { exitCode: 0, level: 'warning', message: `not scored (${outcome.code}): ${outcome.message}` };
  }
  return { exitCode: 1, level: 'error', message: `not scored (${outcome.code}): ${outcome.message}` };
}

export function outputLines(result, inputs) {
  return [
    `score=${result.score}`,
    `letter=${result.letter}`,
    `passed=${result.passed}`,
    `total-checks=${result.total_checks}`,
    `score-url=${scoreRequestUrl(inputs)}`,
  ].map((line) => line.replace(/[\r\n]/g, ' ')).join('\n') + '\n';
}

export function workflowCommand(level, message) {
  const escaped = String(message).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  return `::${level}::${escaped}`;
}
