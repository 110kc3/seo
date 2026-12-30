import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tallySurvey } from './survey.mjs';

const since = process.argv[2];
if (!/^\d{4}-\d{2}-\d{2}$/.test(since ?? '')) {
  console.error('usage: node scripts/survey-report.mjs YYYY-MM-DD');
  process.exit(2);
}
const { repo } = JSON.parse(readFileSync(new URL('../site.config.json', import.meta.url), 'utf8'));
const pages = execFileSync('gh', ['api', '--paginate', '--slurp',
  `repos/${repo}/issues?state=closed&per_page=100&since=${since}T00:00:00Z`],
{ encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const issues = JSON.parse(pages).flat().filter((issue) => issue.created_at.slice(0, 10) >= since);
const { registrations, answered, blockers } = tallySurvey(issues);
console.log(`${registrations} accepted registrations since ${since}; ${answered} answered the question`);
console.table(blockers);
