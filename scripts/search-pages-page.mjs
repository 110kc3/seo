import { page } from './pages.mjs';
import { ANSWER_BY } from './offer-test.mjs';

function runDepositInterest() {
  const button = document.getElementById('deposit');
  const answer = document.getElementById('deposit-answer');
  const finish = () => {
    button.disabled = true;
    answer.textContent = 'Counted. Nothing was charged and no order was made.';
  };
  const stored = (action) => {
    try { return action(localStorage); } catch { return null; }
  };
  if (stored((storage) => storage.getItem('deposit-interest'))) finish();
  button.addEventListener('click', () => {
    button.disabled = true;
    fetch('/api/deposit-interest', { method: 'POST' })
      .then((response) => {
        if (!response.ok) throw new Error('not counted');
        stored((storage) => storage.setItem('deposit-interest', '1'));
        finish();
      })
      .catch(() => {
        button.disabled = false;
        answer.textContent = 'Your answer was not counted. Try again later.';
      });
  });
}

export function searchPagesPage({ base, repo }) {
  const request = `https://github.com/${repo}/issues/new?template=demand-check.yml`;
  const body = `
<style>
  #deposit { font:inherit; padding:.6rem 1rem; border:1px solid var(--border); border-radius:6px; background:var(--card); color:var(--fg); cursor:pointer; }
  #deposit:disabled { opacity:.6; cursor:default; }
  .notice { border-left:3px solid var(--accent); padding-left:.8rem; }
</style>
<h1>Search pages: pay after clicks</h1>
<p class="lede">An idea for makers whose product works but gets no visitors.</p>
<p class="notice"><strong>This service is not available yet.</strong> We ask first and build only if enough makers want it. No payment is taken on this page.</p>

<h2>How it would work</h2>
<ol>
  <li>Your coding agent installs it in your repository.</li>
  <li>It finds what people already search for that your product answers.</li>
  <li>It opens a pull request with a few useful pages for your own site. You decide what to publish.</li>
  <li>It counts the clicks in your own Google Search Console. Searches for your product name do not count.</li>
</ol>

<h2>Planned price</h2>
<p>A $19 refundable deposit. Then $29 a month, only after 100 such clicks in 30 days.</p>

<h2>When it would not help</h2>
<ul>
  <li>Nobody searches for the problem that your product solves. The demand check would say so, and we would refuse the order.</li>
  <li>Your site is new and you need visitors this week. Search results take time, and no clicks are promised.</li>
</ul>

<h2>1. Ask for a free demand check</h2>
<p>The check would tell you if people search for what your product does. <a href="${request}" rel="nofollow">Ask for it in a GitHub issue</a>. The issue is public.
We answer there by ${ANSWER_BY}: either your check, or a note that we will not build this.</p>

<h2>2. Would you pay the deposit?</h2>
<p>The button only counts your answer. It does not charge you and does not make an order.</p>
<p><button id="deposit" type="button">Yes, I would pay the $19 deposit</button></p>
<p id="deposit-answer" aria-live="polite"></p>
<noscript><p>The button needs JavaScript.</p></noscript>
<p class="meta">We count the click like any other request: browser type and network operator, without your IP address or name. Your browser remembers that you answered.</p>
<script>(${runDepositInterest.toString()})();</script>
`;
  return page({
    base,
    path: '/search-pages.html',
    title: 'Search pages: pay after clicks — AI Product Index',
    description: 'A proposed service, not available yet: useful search pages for your product, paid only after measured clicks.',
    body,
    noindex: true,
  });
}
