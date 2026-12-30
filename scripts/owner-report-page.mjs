import { page } from './pages.mjs';

function runOwnerReport() {
  const slug = new URLSearchParams(location.search).get('slug') ?? '';
  const output = document.getElementById('report');
  document.getElementById('slug').value = slug;

  const add = (tag, text, parent = output) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    parent.append(element);
    return element;
  };
  const link = (text, href, parent) => {
    if (!/^https?:\/\//.test(href)) return;
    add('a', text, parent).href = href;
  };
  const table = (headings, rows) => {
    const element = add('table');
    const head = add('tr', undefined, add('thead', undefined, element));
    headings.forEach((heading) => add('th', heading, head));
    const body = add('tbody', undefined, element);
    rows.forEach((cells) => {
      const row = add('tr', undefined, body);
      cells.forEach((cell) => add('td', String(cell), row));
    });
  };

  const showScore = (report) => {
    add('h2', 'Readability score');
    if (!report.score) {
      add('p', 'This listing has no score yet. Scores are refreshed weekly.');
      return;
    }
    add('p', `Current grade: ${report.score.letter} (${report.score.score}/100), checked ${report.score.checked}.`);
    if (!report.score_history_available) add('p', 'The score history is not available at the moment.');
    else if (report.score_history.length) table(['Date', 'Grade', 'Score', 'Check set'],
      [...report.score_history].reverse().map((r) => [r.date, r.letter, r.score, r.check_set]));
    const next = add('p');
    link('See which checks fail now', report.failed_checks, next);
    next.append(' · ');
    link('How to fix each check', report.remedies, next);
  };
  const showHealth = ({ health }) => {
    add('h2', 'Availability');
    add('p', health.state === 'failing'
      ? `Your URL failed ${health.consecutive_weekly_failures} weekly check(s) in a row. The listing is removed after ${health.delisted_at}.`
      : 'No current failure is recorded. The URL is checked once a week, so short outages are not seen.');
    if (health.page_check) add('p', 'Page check: not verified. Your site answers HTTP 403 to our automated check. The listing stays.');
  };
  const showTraffic = ({ traffic }) => {
    add('h2', 'Listing page requests');
    if (!traffic.available) {
      add('p', 'Traffic data is not available at the moment.');
      return;
    }
    add('p', `${traffic.requests} request(s) in the last 30 days. Recording started on ${traffic.recorded_since}.`);
    if (traffic.requests) table(['Client type', 'Requests'], Object.entries(traffic.by_client_type));
    add('p', traffic.note).className = 'meta';
  };

  const show = (report) => {
    output.replaceChildren();
    add('h2', report.name);
    link('Listing page', report.listing_page, add('p'));
    showScore(report);
    showHealth(report);
    showTraffic(report);
  };
  if (!slug) return;
  output.textContent = 'Loading…';
  fetch(`/api/listing-report?slug=${encodeURIComponent(slug)}`)
    .then((response) => response.json())
    .then((report) => (report.ok ? show(report) : (output.textContent = report.error)))
    .catch(() => { output.textContent = 'The report could not be loaded. Try again later.'; });
}

export function ownerReportPage({ base }) {
  const body = `
<h1>Listing report</h1>
<p class="lede">Score history, availability and page requests for one listing. Free, no account.</p>
<form method="get">
  <label for="slug">Listing slug</label>
  <input id="slug" name="slug" required minlength="3" maxlength="64" pattern="[a-z0-9][a-z0-9\\-]*[a-z0-9]" title="3 to 64 lowercase letters, digits or hyphens" autocapitalize="none" spellcheck="false">
  <button type="submit">Show report</button>
</form>
<div id="report" aria-live="polite"></div>
<noscript><p>This page needs JavaScript. The same data is at <code>${base}/api/listing-report?slug=YOUR-SLUG</code>.</p></noscript>
<p class="meta">The report is public, like the listing. JSON: <code>${base}/api/listing-report?slug=YOUR-SLUG</code></p>
<script>(${runOwnerReport.toString()})();</script>
`;
  return page({
    base,
    path: '/owner-report.html',
    title: 'Listing report — AI Product Index',
    description: 'Score history, availability and page requests for one listing in the AI Product Index.',
    body,
    noindex: true,
  });
}
