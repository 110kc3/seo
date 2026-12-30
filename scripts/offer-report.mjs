import { readFileSync } from 'node:fs';
import { issuesCreatedSince } from './repo-issues.mjs';
import { ACCOUNT_LIMIT, OFFER_SINCE, OFFER_UNTIL, PASS, tallyOffer } from './offer-test.mjs';

const { repo, base } = JSON.parse(readFileSync(new URL('../site.config.json', import.meta.url), 'utf8'));
const issues = issuesCreatedSince(repo, OFFER_SINCE);
const { offered, requests, otherRequests } = tallyOffer(issues, repo.split('/')[0]);
const response = await fetch(`${base}/api/stats.json`, { headers: { 'user-agent': 'ai-product-index-snapshot' } });
const { ok, by_path: views = {} } = await response.json();
const count = (bucket) => (ok ? views[bucket] ?? 0 : 'not available');
console.log(`Offer test ${OFFER_SINCE} to ${OFFER_UNTIL}`);
console.log(`accounts that saw the offer: ${offered} of ${ACCOUNT_LIMIT}`);
console.log(`demand check requests: ${requests} (pass: ${PASS.requests}); from other accounts: ${otherRequests}`);
console.log(`deposit clicks, last 30 days: ${count('deposit_interest')} (pass: ${PASS.depositClicks})`);
console.log(`offer page requests, last 30 days, mostly automated: ${count('search_pages')}`);
