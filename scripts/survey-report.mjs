import { readFileSync } from 'node:fs';
import { issuesCreatedSince } from './repo-issues.mjs';
import { tallySurvey } from './survey.mjs';

const since = process.argv[2];
if (!/^\d{4}-\d{2}-\d{2}$/.test(since ?? '')) {
  console.error('usage: node scripts/survey-report.mjs YYYY-MM-DD');
  process.exit(2);
}
const { repo } = JSON.parse(readFileSync(new URL('../site.config.json', import.meta.url), 'utf8'));
const issues = issuesCreatedSince(repo, since);
const { registrations, answered, blockers } = tallySurvey(issues);
console.log(`${registrations} accepted registrations since ${since}; ${answered} answered the question`);
console.table(blockers);
