import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../', import.meta.url));
const workflow = (name) => readFile(join(REPO, '.github/workflows', name), 'utf8');

function runBlock(source, stepName) {
  const lines = source.split('\n');
  const step = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  assert.notEqual(step, -1, `no step named ${stepName}`);
  const start = lines.findIndex((line, i) => i > step && line.trim() === 'run: |') + 1;
  const indent = lines[start].match(/^ */)[0];
  const rest = lines.slice(start);
  const end = rest.findIndex((line) => line.trim() && !line.startsWith(indent));
  return rest.slice(0, end === -1 ? undefined : end).map((line) => line.slice(indent.length)).join('\n');
}

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'pipe' });

async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

async function clonedRepo(t, seed) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = join(root, 'first');
  const second = join(root, 'second');
  const bin = join(root, 'bin');
  git(root, 'init', '--quiet', '--bare', '-b', 'main', 'origin.git');
  git(root, 'clone', '--quiet', 'origin.git', 'first');
  git(first, 'checkout', '--quiet', '-B', 'main');
  await seed(first);
  git(first, 'add', '-A');
  git(first, 'commit', '--quiet', '-m', 'seed');
  git(first, 'push', '--quiet', 'origin', 'main');
  git(root, 'clone', '--quiet', 'origin.git', 'second');
  await put(bin, 'sleep', '#!/bin/sh\nexit 0\n');
  await put(bin, 'node', `#!/bin/sh
case "$1" in
  scripts/process-issue.mjs) exec "${process.execPath}" "$@" ;;
  --test) exit "\${CATALOG_TEST_EXIT:-0}" ;;
esac
exit 0
`);
  await chmod(join(bin, 'sleep'), 0o755);
  await chmod(join(bin, 'node'), 0o755);
  return { root, first, second, bin };
}

async function runStep({ cwd, bin, root }, script, env = {}) {
  const outputFile = join(root, 'github_output');
  await writeFile(outputFile, '');
  const code = await new Promise((resolve) => {
    execFile('bash', ['-e', '-o', 'pipefail', '-c', script], {
      cwd,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: outputFile, SKIP_LIVENESS: '1', ...env },
    }, (error) => resolve(error ? error.code : 0));
  });
  return { code, output: await readFile(outputFile, 'utf8') };
}

const LISTING = {
  slug: 'race-slug',
  name: 'Race',
  url: 'https://race.example.com',
  description: 'A product used only by the workflow tests, long enough for the schema.',
  category: 'api',
  pricing: 'free',
};

async function seedRegistry(root) {
  await cp(join(REPO, 'scripts'), join(root, 'scripts'), { recursive: true });
  await cp(join(REPO, 'site.config.json'), join(root, 'site.config.json'));
  await cp(join(REPO, '.gitignore'), join(root, '.gitignore'));
  await put(root, 'listings/.keep', '');
}

const submission = (user, listing = LISTING, title = '[register] Race') => ({
  ISSUE_TITLE: title,
  ISSUE_USER: user,
  ISSUE_BODY: JSON.stringify(listing),
  ISSUE_NUMBER: '1',
  SLUG: listing.slug,
  VERB: 'Add',
});

test('losing a slug race is reported as a rejection, not as a pending retry', async (t) => {
  const repo = await clonedRepo(t, seedRegistry);
  const script = runBlock(await workflow('register.yml'), 'Build, commit, push');
  const winner = submission('winner');
  const loser = submission('loser');
  await runStep({ ...repo, cwd: repo.first }, 'node scripts/process-issue.mjs', winner);
  await runStep({ ...repo, cwd: repo.second }, 'node scripts/process-issue.mjs', loser);
  assert.equal((await runStep({ ...repo, cwd: repo.first }, script, winner)).code, 0);

  const lost = await runStep({ ...repo, cwd: repo.second }, script, loser);
  assert.equal(lost.code, 1);
  assert.match(lost.output, /^rejected=true$/m);
  assert.match(await readFile(join(repo.second, 'result.md'), 'utf8'), /slug already registered: race-slug/);

  const source = await workflow('register.yml');
  assert.ok(source.includes("steps.commit_push.outputs.rejected != 'true'"));
  assert.ok(source.includes("steps.process.outcome == 'failure' || steps.commit_push.outputs.rejected == 'true'"));
  assert.ok(source.includes('steps.process.outputs.keep_open || steps.commit_push.outputs.keep_open'));
});

test('a repeated identical update is accepted as already applied', async (t) => {
  const repo = await clonedRepo(t, seedRegistry);
  const script = runBlock(await workflow('register.yml'), 'Build, commit, push');
  const register = submission('owner');
  const update = submission('owner', LISTING, '[update] Race');
  for (const env of [register, update, update]) {
    assert.equal((await runStep({ ...repo, cwd: repo.first }, 'node scripts/process-issue.mjs', env)).code, 0);
    assert.equal((await runStep({ ...repo, cwd: repo.first }, script, env)).code, 0);
  }
});

test('a health push retry keeps the traffic reading and the probe results', async (t) => {
  const readings = ['api/traffic.json', 'api/x402/health.json', 'api/mcp/health.json'];
  const repo = await clonedRepo(t, async (root) => {
    for (const path of readings) await put(root, path, 'old\n');
  });
  await put(repo.first, 'listings/new.json', '{}\n');
  git(repo.first, 'add', '-A');
  git(repo.first, 'commit', '--quiet', '-m', 'registration during the run');
  git(repo.first, 'push', '--quiet', 'origin', 'main');
  for (const path of readings) await put(repo.second, path, 'new\n');

  const script = runBlock(await workflow('health.yml'), 'Commit health state / delistings / catalog');
  const result = await runStep({ ...repo, cwd: repo.second }, script);
  assert.equal(result.code, 0);
  assert.match(result.output, /pushed=true/);
  for (const path of readings) {
    assert.equal(git(repo.root, '--git-dir=origin.git', 'show', `main:${path}`).toString(), 'new\n');
  }
  assert.equal(git(repo.root, '--git-dir=origin.git', 'show', 'main:listings/new.json').toString(), '{}\n');
});

test('refreshed catalogs that fail the deploy tests are not published', async (t) => {
  const script = runBlock(await workflow('health.yml'), 'Keep the published catalogs if the refreshed ones fail the tests');
  for (const [testExit, kept] of [['0', 'new'], ['1', 'old']]) {
    const repo = await clonedRepo(t, async (root) => {
      await put(root, 'api/mcp/catalog.json', 'old\n');
      await put(root, 'api/x402/catalog.json', 'old\n');
    });
    await put(repo.first, 'api/mcp/catalog.json', 'new\n');
    await put(repo.first, 'api/mcp/catalog-9.json', 'new\n');
    assert.equal((await runStep({ ...repo, cwd: repo.first }, script, { CATALOG_TEST_EXIT: testExit })).code, 0);
    assert.equal(await readFile(join(repo.first, 'api/mcp/catalog.json'), 'utf8'), `${kept}\n`);
    const added = await readFile(join(repo.first, 'api/mcp/catalog-9.json'), 'utf8').catch(() => null);
    assert.equal(added, kept === 'new' ? 'new\n' : null);
  }
});

const jq = (filter, input, ...args) => execFileSync('jq', [...args, filter], { input: JSON.stringify(input) }).toString().trim();

test('title prefixes match in any letter case', async () => {
  const load = (await workflow('register.yml')).match(/jq -e '([^']*\.title \| test[^']*)'/)[1];
  const sweep = (await workflow('deploy.yml')).match(/--jq '([^']*\.title \| test[^']*\.number)'/)[1];
  const removal = (await workflow('deploy.yml')).match(/jq -e '(\.title \| test\("\^\\\\\[remove[^']*)'/)[1];
  for (const title of ['[register] Foo', '[Register] Foo', '[UPDATE] Foo']) {
    assert.equal(jq(load, { state: 'open', pull: false, title }), 'true', title);
    assert.equal(jq(sweep, [{ number: 7, title }]), '7', title);
  }
  assert.equal(jq(load, { state: 'open', pull: false, title: 'About [register]' }), 'false');
  assert.equal(jq(removal, { title: '[Remove] Foo' }), 'true');
});

test('only real recovery runs count as recovery attempts', async () => {
  const filter = (await workflow('deploy.yml')).match(/--json displayTitle,event,status --jq "(.*)"\)$/m)[1]
    .replaceAll('\\"', '"').replace('$issue', '7');
  const run = (event) => ({ displayTitle: 'Recover issue #7', event, status: 'completed' });
  assert.equal(JSON.parse(jq(filter, [run('issues'), run('workflow_dispatch')])).length, 1);
});

test('a promised retry is picked up by the sweep and by the recovery run', async () => {
  const register = await workflow('register.yml');
  const promised = register.match(/echo "(Your listing [^"]*The registration will be retried\.)"/)[1];
  const sweep = (await workflow('deploy.yml')).match(/'(\.createdAt < \$cutoff[^']*)'/)[1];
  const replies = register.match(/--jq '(\[\.\[\] \| select\(\.user\.login[^']*)'/)[1];
  const issue = (...bodies) => ({
    createdAt: '2026-01-01T00:00:00Z',
    comments: bodies.map((body) => ({ author: { login: 'github-actions' }, body })),
  });
  const unanswered = (value) => jq(sweep, value, '--arg', 'cutoff', '2026-01-02T00:00:00Z');
  assert.equal(unanswered(issue(promised)), 'true');
  assert.equal(unanswered(issue(promised, '## Registered')), 'false');
  const bot = (body) => ({ user: { login: 'github-actions[bot]' }, body });
  assert.equal(jq(replies, [bot(promised)]), '0');
  assert.equal(jq(replies, [bot(promised), bot('## Registered')]), '1');
});

async function runLoadStep(t, issue, { event = 'issues', comments = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'load-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  await put(root, 'issue.json', JSON.stringify({ number: 7, user: 'someone', state: 'open', created: '2026-01-01T00:00:00Z', pull: false, body: '', ...issue }));
  await put(root, 'comments.json', JSON.stringify(comments));
  await put(bin, 'gh', `#!/bin/bash
echo "$*" >> "${root}/calls"
case "$*" in
  *"/comments --paginate"*) jq "\${@: -1}" "${root}/comments.json" ;;
  "api repos/o/r/issues/7 "*) cat "${root}/issue.json" ;;
  "issue comment"*) cat "\${@: -1}" > "${root}/reply.md" ;;
esac
`);
  await chmod(join(bin, 'gh'), 0o755);
  const script = runBlock(await workflow('register.yml'), 'Load issue');
  const result = await runStep({ cwd: root, bin, root }, script, { GITHUB_REPOSITORY: 'o/r', ISSUE_NUMBER: '7', EVENT_NAME: event });
  const calls = (await readFile(join(root, 'calls'), 'utf8')).trim().split('\n');
  return { ...result, calls, reply: await readFile(join(root, 'reply.md'), 'utf8').catch(() => null) };
}

const formSurvey = '\r\n\r\n### What blocks this project now?\r\n\r\n_No response_\r\n\r\n### One free test\r\n\r\n- [ ] You may reply in this issue with one free test for this.';
const formBody = `### Listing JSON\r\n\r\n\`\`\`json\r\n${JSON.stringify(LISTING, null, 2)}\r\n\`\`\``;

test('listing JSON without a title prefix gets an answer instead of silence', async (t) => {
  for (const [title, body] of [['Register: Race', formBody], ['Register Race', formBody], ['Race', formBody + formSurvey], ['Race', JSON.stringify(LISTING)]]) {
    const { code, output, reply, calls } = await runLoadStep(t, { title, body });
    assert.equal(code, 0, title);
    assert.match(output, /^skip=true$/m, title);
    assert.match(reply, /title does not start with `\[register\]`/, title);
    assert.ok(calls.some((call) => call.startsWith('issue close 7')), title);
  }
});

test('an unprefixed submission is answered only once', async (t) => {
  const comments = [{ user: { login: 'github-actions[bot]' }, body: '## Not registered' }];
  const { reply, output } = await runLoadStep(t, { title: 'Register: Race', body: formBody }, { event: 'workflow_dispatch', comments });
  assert.equal(reply, null);
  assert.match(output, /^skip=true$/m);
});

test('issues that are not submissions get no automatic reply', async (t) => {
  for (const issue of [
    { title: 'Register page is broken', body: 'The form does not open.' },
    { title: 'Wrong rejection', body: `This was rejected:\n${formBody}` },
    { title: '[hire] Work', body: formBody },
    { title: 'Register: Race', body: formBody, state: 'closed' },
    { title: 'Register: Race', body: formBody, pull: true },
    { title: 'Register: Race', body: '```json\n[1]\n```' },
  ]) {
    const { code, output, reply } = await runLoadStep(t, issue);
    assert.equal(code, 0, issue.title);
    assert.match(output, /^skip=true$/m, issue.title);
    assert.equal(reply, null, issue.title);
  }
});

test('a prefixed submission is still handed to processing unchanged', async (t) => {
  const { code, output, reply } = await runLoadStep(t, { title: '[Register] Race', body: formBody });
  assert.equal(code, 0);
  assert.match(output, /^skip=false$/m);
  assert.equal(JSON.parse(output.match(/^json=(.*)$/m)[1]).body, formBody);
  assert.equal(reply, null);
});
