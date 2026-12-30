import { test } from 'node:test';
import assert from 'node:assert/strict';
import { submittedJson } from './submission-json.mjs';

const LISTING = { slug: 'a', machine_endpoints: { mcp: 'https://a.example/mcp' } };
const JSON_TEXT = JSON.stringify(LISTING, null, 2);
const SURVEY = '\n\n### What blocks this project now?\n\n_No response_\n\n### One free test\n\n- [ ] You may reply';

test('valid listing JSON is read whatever surrounds it', () => {
  for (const body of [
    JSON_TEXT,
    `\`\`\`json\n${JSON_TEXT}\n\`\`\``,
    `### Listing JSON\r\n\r\n\`\`\`json\r\n${JSON_TEXT}\r\n\`\`\`${SURVEY}`,
    `\`json\r\n${JSON_TEXT}\r\n\``,
    `~~~json\n${JSON_TEXT}\n~~~\n`,
    `\`\`\`json\n${JSON_TEXT}\n\n\npricing free = free protocol docs access\n\`\`\``,
    `\`\`\`json\n\`\`\`json\n${JSON_TEXT}\n\`\`\`\n\`\`\`${SURVEY}`,
  ]) assert.deepEqual(submittedJson(body), { value: LISTING }, body.slice(0, 40));
});

test('unusable text is still reported', () => {
  for (const body of ['', '   ', null, '```json\n\n```']) assert.deepEqual(submittedJson(body), { missing: true });
  for (const body of ['hello', '{"a":', '{"a":1} and {"b":2}', '} {']) assert.ok(submittedJson(body).error instanceof SyntaxError, body);
});
