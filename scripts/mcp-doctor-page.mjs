import { page } from './pages.mjs';

function runMcpDoctor() {
  const form = document.getElementById('check');
  const button = form.querySelector('button');
  const output = document.getElementById('report');
  const results = {
    working: 'Working MCP server',
    protected: 'Protected MCP server or URL',
    page: 'Web page or document, not an MCP server',
    redirect: 'Redirect',
    unreachable: 'No answer',
    'unsupported-transport': 'Deprecated transport',
    broken: 'Not a working MCP server',
  };
  const severities = { error: 'Error', warning: 'Warning', info: 'Note' };

  const add = (tag, text, parent = output) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    parent.append(element);
    return element;
  };
  const showFinding = (finding) => {
    const box = add('div');
    box.className = 'card finding';
    add('strong', `${severities[finding.severity]}: `, box);
    box.append(finding.message);
    if (finding.detail) add('p', finding.detail, box).className = 'meta';
    add('p', `Fix: ${finding.remedy}`, box);
  };
  const show = (report) => {
    output.replaceChildren();
    add('h2', results[report.status] ?? report.status);
    const facts = [
      ['URL', report.url],
      ['Server', report.server],
      ['MCP revisions', report.protocolVersions.join(', ')],
      ['Tools', report.toolCount],
    ].filter(([, value]) => value !== undefined && value !== '');
    const list = add('ul');
    facts.forEach(([label, value]) => add('li', `${label}: ${value}`, list));
    const { error, warning, info } = report.counts;
    add('p', `${error} error(s), ${warning} warning(s), ${info} note(s)`);
    ['error', 'warning', 'info'].forEach((severity) =>
      report.findings.filter((finding) => finding.severity === severity).forEach(showFinding));
  };
  const check = async (url) => {
    const response = await fetch('/api/mcp-check', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }),
    });
    const report = await response.json().catch(() => null);
    if (!report) throw new Error('The check stopped. The tool list can be too large for this page. Use the command-line tool below.');
    if (!report.ok) throw new Error(report.error);
    return report;
  };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    button.disabled = true;
    output.textContent = 'Checking… This can take up to 30 seconds.';
    try {
      show(await check(form.elements.url.value.trim()));
    } catch (error) {
      output.textContent = error instanceof TypeError ? 'The check could not be started. Try again later.' : error.message;
    } finally {
      button.disabled = false;
    }
  });
}

export function mcpDoctorPage({ base }) {
  const body = `
<style>
  form { display:flex; flex-wrap:wrap; gap:.5rem; align-items:center; }
  form label { flex-basis:100%; }
  form input { flex:1 1 16rem; min-width:0; padding:.5rem .7rem; font:inherit; color:var(--fg); background:var(--bg); border:1px solid var(--muted); border-radius:6px; }
  form button { padding:.5rem 1.1rem; font:inherit; color:var(--bg); background:var(--accent); border:1px solid var(--accent); border-radius:6px; cursor:pointer; }
  form button:disabled { opacity:.6; cursor:wait; }
  #report { overflow-wrap:anywhere; }
  .finding { margin:.7rem 0; }
  .finding p { margin:.4rem 0 0; }
</style>
<h1>MCP Doctor</h1>
<p class="lede">Check a remote MCP server from its URL. See if it works, how large its
tool definitions are, and which parts a model cannot understand well.</p>
<form id="check" method="post">
  <label for="url">URL of the MCP server</label>
  <input id="url" name="url" type="url" required maxlength="2048" pattern="https://.*" title="A public https URL" placeholder="https://example.com/mcp" autocapitalize="none" autocomplete="off" spellcheck="false">
  <button type="submit">Check</button>
</form>
<div id="report" aria-live="polite"></div>
<noscript><p>This page needs JavaScript. You can use the command-line tool below.</p></noscript>

<h2>What it does</h2>
<ul>
  <li>It connects to the server, reads its tool list and closes the connection. <strong>It never runs a tool.</strong></li>
  <li>It accepts no tokens. For a server with a login, it checks only the login information.</li>
  <li>It checks only public HTTPS servers, and reads at most 1 MB in one answer.</li>
  <li>We do not store the URL or the report. Do not enter a URL that contains a secret key.</li>
</ul>
<p>The severities are our judgement. The result does not prove conformance with the MCP specification.</p>

<h2>Check without these limits</h2>
<p>The same check is a free, open-source command-line tool and GitHub Action. It needs Node 22 or newer.</p>
<pre><code>npx github:110kc3/mcp-doctor https://example.com/mcp</code></pre>
<p><a href="https://github.com/110kc3/mcp-doctor">Documentation and source code</a> ·
<a href="https://github.com/110kc3/mcp-doctor/issues">Report a problem</a></p>
<p class="meta">Do you operate a server that this page checked, and do you want it blocked? Refuse the user-agent
<code>mcp-doctor</code>, or open an issue.</p>
<script>(${runMcpDoctor.toString()})();</script>
`;
  return page({
    base,
    path: '/mcp-doctor.html',
    title: 'MCP Doctor — check a remote MCP server',
    description: 'Free check of a remote MCP server from its URL: connection, tool definition size, missing descriptions and tool names that cause problems.',
    body,
  });
}
