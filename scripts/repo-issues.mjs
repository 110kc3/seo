import { execFileSync } from 'node:child_process';

export function parseIssueLines(output) {
  return output.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

export function issuesCreatedSince(repo, since) {
  const output = execFileSync('gh', ['api', '--paginate', '--jq', '.[] | tojson',
    `repos/${repo}/issues?state=all&per_page=100&since=${since}T00:00:00Z`],
  { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return parseIssueLines(output).filter((issue) => issue.created_at.slice(0, 10) >= since);
}
