import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { BLOCKERS, BLOCKER_QUESTION, CONSENT_QUESTION, surveyAnswer, tallySurvey } from './survey.mjs';

const fence = (value) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
const form = (label, mark) => `### Listing JSON\n\n${fence({ slug: 'a' })}\n\n### ${BLOCKER_QUESTION}\n\n${label}\n\n### ${CONSENT_QUESTION}\n\n- [${mark}] You may reply`;
const issue = (login, body, over = {}) => ({ title: '[register] X', state_reason: 'completed', user: { login }, body, ...over });

test('answers are read from JSON and from the issue form', () => {
  assert.deepEqual(surveyAnswer(fence({ blocker: 'quality', follow_up_ok: true })), { blocker: 'quality', followUp: true });
  assert.deepEqual(surveyAnswer('{"blocker":"nothing"}'), { blocker: 'nothing', followUp: false });
  assert.deepEqual(surveyAnswer(form(BLOCKERS.first_users, 'X').replaceAll('\n', '\r\n')), { blocker: 'first_users', followUp: true });
  assert.deepEqual(surveyAnswer(form('_No response_', ' ')), { blocker: null, followUp: false });
  for (const body of [null, '', 'text', '[]', 'null', '{"blocker":"constructor"}', '{"blocker":{}}', '{"blocker":{"toString":1,"valueOf":1}}', '{"blocker":["quality"]}']) {
    assert.deepEqual(surveyAnswer(body), { blocker: null, followUp: false });
  }
});

test('accounts are counted once per answer and rejected issues are ignored', () => {
  const users = fence({ blocker: 'first_users', follow_up_ok: true });
  const result = tallySurvey([
    issue('a', users), issue('a', users), issue('b', fence({ blocker: 'first_users' })), issue('c', fence({ slug: 'c' })),
    issue('d', users, { state_reason: 'not_planned' }), issue('e', users, { title: '[update] X' }),
  ]);
  assert.equal(result.registrations, 4);
  assert.equal(result.answered, 3);
  assert.deepEqual(result.blockers[0], { blocker: 'first_users', accounts: 2, consented: 1 });
});

test('the issue form offers exactly the questions and answers that are counted', async () => {
  const template = await readFile(new URL('../.github/ISSUE_TEMPLATE/register.yml', import.meta.url), 'utf8');
  assert.ok(template.includes(`label: ${BLOCKER_QUESTION}`));
  assert.ok(template.includes(`label: ${CONSENT_QUESTION}`));
  const options = [...template.matchAll(/^ {8}- (?!label)(.+)$/gm)].map((match) => match[1]);
  assert.deepEqual(options, Object.values(BLOCKERS));
});
