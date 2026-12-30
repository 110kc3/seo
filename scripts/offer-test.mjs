export const OFFER_SINCE = '2026-12-31';
export const OFFER_UNTIL = '2027-01-20';
export const ANSWER_BY = '31 January 2027';
export const ACCOUNT_LIMIT = 100;
export const REQUEST_PREFIX = '[demand-check]';
export const PASS = { requests: 10, depositClicks: 3 };

export const offerIsOpen = (today) => today <= OFFER_UNTIL;

const startsWith = (issue, prefix) => issue.title.trim().toLowerCase().startsWith(prefix);

function firstAccounts(issues, limit) {
  const accounts = new Set();
  for (const issue of issues) if (accounts.size < limit) accounts.add(issue.user.login);
  return accounts;
}

export function tallyOffer(issues, owner) {
  const submitted = issues
    .filter((issue) => !issue.pull_request && issue.user.login !== owner)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  const offered = firstAccounts(submitted.filter((issue) => startsWith(issue, '[register]')
    && issue.state_reason === 'completed' && offerIsOpen(issue.created_at.slice(0, 10))), ACCOUNT_LIMIT);
  const requested = firstAccounts(submitted.filter((issue) => startsWith(issue, REQUEST_PREFIX)), Infinity);
  return { offered: offered.size, requests: [...requested].filter((login) => offered.has(login)).length, otherRequests: [...requested].filter((login) => !offered.has(login)).length };
}
