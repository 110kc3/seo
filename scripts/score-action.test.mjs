import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  InputError, checkGuideUrl, classifyResponse, decide, outputLines, parseInputs,
  renderSummary, requestScore, scoreRequestUrl, workflowCommand,
} from '../action/score-check.mjs';

const run = promisify(execFile);
const ACTION_DIR = new URL('../action/', import.meta.url);

const scored = {
  ok: true,
  url: 'https://example.com/',
  letter: 'C',
  score: 61,
  max_score: 100,
  check_set: 'v2',
  passed: 12,
  total_checks: 20,
  interpretation: 'Checklist coverage only.',
  checks: [
    { id: 'llms_txt', label: 'llms.txt', pass: false, weight: 15 },
    { id: 'https', label: 'HTTPS', pass: true, weight: 5 },
    { id: 'open_graph', label: 'Open | Graph', pass: false, weight: 4 },
  ],
};

const defaults = (overrides = {}) => parseInputs({ INPUT_URL: 'https://example.com', ...overrides });

test('inputs default to v2, threshold 0, warnings on service errors and the live index', () => {
  assert.deepEqual(defaults(), {
    url: 'https://example.com/',
    minScore: 0,
    checkSet: 'v2',
    failOnServiceError: false,
    apiBase: 'https://index.percall.dev',
  });
});

test('inputs reject missing, malformed or unsafe values', () => {
  assert.throws(() => parseInputs({}), InputError);
  assert.throws(() => defaults({ INPUT_URL: 'example.com' }), /absolute URL/);
  assert.throws(() => defaults({ INPUT_URL: 'ftp://example.com' }), /http or https/);
  assert.throws(() => defaults({ 'INPUT_MIN-SCORE': '101' }), /0 to 100/);
  assert.throws(() => defaults({ 'INPUT_MIN-SCORE': '7.5' }), /0 to 100/);
  assert.throws(() => defaults({ 'INPUT_CHECK-SET': 'v3' }), /v1 or v2/);
  assert.throws(() => defaults({ 'INPUT_FAIL-ON-SERVICE-ERROR': 'yes' }), /"true" or "false"/);
  assert.throws(() => defaults({ 'INPUT_API-BASE': 'http://index.percall.dev' }), /https/);
});

test('the score request encodes the target and names the check set', () => {
  const inputs = defaults({ INPUT_URL: 'https://example.com/a?b=c&d', 'INPUT_CHECK-SET': 'v1', 'INPUT_API-BASE': 'https://x.test/' });
  assert.equal(scoreRequestUrl(inputs), 'https://x.test/api/score?url=https%3A%2F%2Fexample.com%2Fa%3Fb%3Dc%26d&checks=v1');
});

test('responses are classified as scored, target errors or service errors', () => {
  assert.equal(classifyResponse(200, scored).kind, 'scored');
  assert.equal(classifyResponse(502, { ok: false, code: 'audit_failed', error: 'down' }).kind, 'target_error');
  assert.equal(classifyResponse(400, { ok: false, code: 'invalid', errors: ['bad url'] }).message, 'bad url');
  assert.equal(classifyResponse(429, { ok: false, code: 'rate_limited', error: 'slow down' }).kind, 'service_error');
  assert.equal(classifyResponse(503, null).kind, 'service_error');
  assert.equal(classifyResponse(0, { code: 'network_error' }).kind, 'service_error');
  assert.equal(classifyResponse(200, { ok: true }).kind, 'target_error');
});

test('a network failure becomes a service error instead of throwing', async () => {
  const outcome = await requestScore(defaults(), async () => { throw new Error('ECONNRESET'); });
  assert.equal(outcome.kind, 'service_error');
  assert.match(outcome.message, /ECONNRESET/);
});

test('the threshold fails only below min-score, and service errors warn unless asked to fail', () => {
  const ok = { kind: 'scored', result: scored };
  assert.equal(decide(ok, defaults({ 'INPUT_MIN-SCORE': '61' })).exitCode, 0);
  assert.equal(decide(ok, defaults({ 'INPUT_MIN-SCORE': '62' })).exitCode, 1);
  const outage = { kind: 'service_error', code: 'rate_limited', message: 'later' };
  assert.deepEqual(decide(outage, defaults()).level, 'warning');
  assert.equal(decide(outage, defaults()).exitCode, 0);
  assert.equal(decide(outage, defaults({ 'INPUT_FAIL-ON-SERVICE-ERROR': 'true' })).exitCode, 1);
  assert.equal(decide({ kind: 'target_error', code: 'audit_failed', message: 'down' }, defaults()).exitCode, 1);
});

test('the summary ranks failing checks by weight, links free guides and escapes table cells', () => {
  const summary = renderSummary(scored, defaults());
  assert.match(summary, /\*\*C — 61\/100\*\*/);
  assert.ok(summary.indexOf('llms.txt') < summary.indexOf('Open \\| Graph'));
  assert.ok(summary.includes(checkGuideUrl('https://index.percall.dev', 'llms_txt')));
  assert.ok(!summary.includes('| HTTPS |'));
  assert.match(summary, /Checklist coverage only\./);
});

test('outputs and workflow commands cannot be split by injected newlines', () => {
  const lines = outputLines({ ...scored, letter: 'C\nscore=100' }, defaults());
  assert.equal(lines.split('\n').filter((l) => l.startsWith('score=')).length, 1);
  assert.equal(workflowCommand('error', 'a\nb%'), '::error::a%0Ab%25');
});

test('action.yml declares every input the script reads and runs the shipped entry point', async () => {
  const metadata = await readFile(new URL('action.yml', ACTION_DIR), 'utf8');
  for (const input of ['url', 'min-score', 'check-set', 'fail-on-service-error', 'api-base']) {
    assert.match(metadata, new RegExp(`^  ${input}:$`, 'm'), `action.yml lacks input ${input}`);
  }
  for (const output of ['score', 'letter', 'passed', 'total-checks', 'score-url']) {
    assert.match(metadata, new RegExp(`^  ${output}:$`, 'm'), `action.yml lacks output ${output}`);
  }
  assert.match(metadata, /^  using: node24$/m);
  assert.match(metadata, /^  main: main\.mjs$/m);
  await readFile(new URL('main.mjs', ACTION_DIR));
});

async function runAction(env, responder) {
  const dir = await mkdtemp(join(tmpdir(), 'score-action-'));
  try {
    const stub = join(dir, 'fetch.mjs');
    await writeFile(stub, `globalThis.fetch = async (url) => (${responder})(String(url));\n`);
    const outputFile = join(dir, 'output');
    const summaryFile = join(dir, 'summary');
    await writeFile(outputFile, '');
    await writeFile(summaryFile, '');
    const result = await run(process.execPath, ['--import', stub, fileURLToPath(new URL('main.mjs', ACTION_DIR))], {
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: outputFile, GITHUB_STEP_SUMMARY: summaryFile, ...env },
    }).then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));
    return { ...result, output: await readFile(outputFile, 'utf8'), summary: await readFile(summaryFile, 'utf8') };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('the entry point writes outputs and a summary, and fails below the threshold', async () => {
  const responder = `() => Response.json(${JSON.stringify(scored)})`;
  const passing = await runAction({ INPUT_URL: 'https://example.com', 'INPUT_MIN-SCORE': '60' }, responder);
  assert.equal(passing.code, 0, passing.stderr);
  assert.match(passing.output, /^score=61$/m);
  assert.match(passing.summary, /Agent-readability score/);
  assert.match(passing.stdout, /::notice::score 61 \(C\)/);

  const failing = await runAction({ INPUT_URL: 'https://example.com', 'INPUT_MIN-SCORE': '90' }, responder);
  assert.equal(failing.code, 1);
  assert.match(failing.stdout, /::error::score 61 is below min-score 90/);
});

test('the entry point warns on a rate limit and rejects bad inputs', async () => {
  const limited = await runAction({ INPUT_URL: 'https://example.com' },
    `() => Response.json({ ok: false, code: 'rate_limited', error: 'limit' }, { status: 429 })`);
  assert.equal(limited.code, 0, limited.stderr);
  assert.match(limited.stdout, /::warning::not scored \(rate_limited\)/);
  assert.equal(limited.output, '');

  const invalid = await runAction({ INPUT_URL: 'not a url' }, `() => { throw new Error('must not fetch'); }`);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stdout, /::error::url must be an absolute URL/);
});
