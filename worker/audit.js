
import { urlError } from '../scripts/validate.mjs';

const MAX_HTML_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const UA = 'ai-product-index-auditor (+https://index.kc-it.pl/llms.txt)';

const AI_CRAWLER_AGENTS = [
  'GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-User',
  'Claude-SearchBot', 'anthropic-ai', 'PerplexityBot', 'Google-Extended', 'CCBot',
];

async function get(url, { as = 'text', maxBytes = MAX_HTML_BYTES, fetchImpl = fetch, signHeaders = null, accept = '*/*' } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const signed = signHeaders ? await signHeaders('GET', url) : {};
    const resp = await fetchImpl(url, {
      redirect: 'follow',
      signal: ctl.signal,
      headers: { 'user-agent': UA, accept, ...signed },
    });
    const type = resp.headers?.get?.('content-type') ?? null;
    const landed = resp.url || url;
    if (as === 'status') return { status: resp.status, ok: resp.ok, url: landed, type };
    const buf = await resp.arrayBuffer();
    const body = new TextDecoder().decode(buf.slice(0, maxBytes));
    return { status: resp.status, ok: resp.ok, url: landed, type, body, truncated: buf.byteLength > maxBytes };
  } catch (e) {
    return { status: 0, ok: false, url, error: e.name === 'AbortError' ? 'timeout' : (e.cause?.code ?? e.name) };
  } finally {
    clearTimeout(timer);
  }
}

async function readHead(html, baseUrl) {
  const out = {
    title: '', description: '', canonical: '', jsonLd: [], alternates: [],
    og: { title: '', description: '', image: '' },
  };
  let inTitle = false;
  let inLd = false;
  let ldBuf = '';
  const rewriter = new HTMLRewriter()
    .on('title', {
      element() { inTitle = true; },
      text(t) { if (inTitle) out.title += t.text; },
    })
    .on('meta', {
      element(el) {
        const name = (el.getAttribute('name') ?? '').toLowerCase();
        const prop = (el.getAttribute('property') ?? '').toLowerCase();
        const content = el.getAttribute('content') ?? '';
        if (name === 'description') out.description = content;
        if (prop === 'og:title') out.og.title = content;
        if (prop === 'og:description') out.og.description = content;
        if (prop === 'og:image') out.og.image = content;
      },
    })
    .on('link', {
      element(el) {
        const rel = (el.getAttribute('rel') ?? '').toLowerCase();
        const href = el.getAttribute('href') ?? '';
        if (rel === 'canonical') out.canonical = href;
        if (rel.split(/\s+/).includes('alternate')) {
          out.alternates.push({ type: (el.getAttribute('type') ?? '').toLowerCase(), href });
        }
      },
    })
    .on('script', {
      element(el) {
        inLd = (el.getAttribute('type') ?? '').toLowerCase() === 'application/ld+json';
        if (inLd) ldBuf = '';
      },
      text(t) {
        if (!inLd) return;
        ldBuf += t.text;
        if (t.lastInTextNode) { out.jsonLd.push(ldBuf); inLd = false; }
      },
    });
  await rewriter.transform(new Response(html)).arrayBuffer();
  out.title = out.title.trim();
  if (out.canonical) {
    try { out.canonical = new URL(out.canonical, baseUrl).toString(); } catch { /* leave raw */ }
  }
  return out;
}

const ROBOTS_LINE = /^([A-Za-z-]+)\s*:\s*(.*)$/;
const PRODUCT_TOKEN = /^(?:\*|[A-Za-z_-]+)/;

function normalizeRobotsPath(path) {
  return path
    .replace(/%[0-9a-f]{2}/gi, (encoded) => {
      const char = String.fromCharCode(parseInt(encoded.slice(1), 16));
      return /[A-Za-z0-9._~-]/.test(char) ? char : encoded.toUpperCase();
    })
    .replace(/[^\x00-\x7f]+/g, (text) => encodeURIComponent(text));
}

function parseRobotsGroups(robotsText) {
  const groups = [];
  let group = null;
  for (const rawLine of robotsText.split(/\r\n|\r|\n/)) {
    const match = rawLine.replace(/#.*$/, '').trim().match(ROBOTS_LINE);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();
    if (key === 'user-agent') {
      if (!group || group.hasRules) {
        group = { agents: [], rules: [], hasRules: false };
        groups.push(group);
      }
      const token = value.match(PRODUCT_TOKEN)?.[0];
      if (token) group.agents.push(token.toLowerCase());
    } else if (group && (key === 'allow' || key === 'disallow')) {
      group.hasRules = true;
      if (value) group.rules.push({ allow: key === 'allow', pattern: normalizeRobotsPath(value) });
    }
  }
  return groups;
}

function robotsPatternMatches(pattern, path) {
  const anchored = pattern.endsWith('$');
  const [prefix, ...rest] = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  if (!path.startsWith(prefix)) return false;
  if (rest.length === 0) return !anchored || path === prefix;
  const suffix = anchored ? rest.pop() : '';
  let position = prefix.length;
  for (const part of rest) {
    const found = path.indexOf(part, position);
    if (found === -1) return false;
    position = found + part.length;
  }
  return path.length - suffix.length >= position && path.endsWith(suffix);
}

function rulesBlockPath(rules, path) {
  let winner = null;
  for (const rule of rules) {
    if (!robotsPatternMatches(rule.pattern, path)) continue;
    const longer = !winner || rule.pattern.length > winner.pattern.length;
    const allowTie = winner && rule.allow && rule.pattern.length === winner.pattern.length;
    if (longer || allowTie) winner = rule;
  }
  return winner !== null && !winner.allow;
}

function robotsBlockedAgents(robotsText, agents, path = '/') {
  const groups = parseRobotsGroups(robotsText);
  const target = normalizeRobotsPath(path);
  const groupsNaming = (token) => groups.filter((group) => group.agents.includes(token));
  return agents.filter((agent) => {
    const named = groupsNaming(agent.toLowerCase());
    const applicable = named.length ? named : groupsNaming('*');
    return rulesBlockPath(applicable.flatMap((group) => group.rules), target);
  });
}

function llmsTxtShape(text) {
  const lines = text.split(/\r?\n/);
  const h1 = lines.findIndex((l) => /^#\s+\S/.test(l));
  const quote = lines.findIndex((l) => /^>\s*\S/.test(l));
  return { hasH1: h1 !== -1, hasSummary: quote !== -1 && (h1 === -1 || quote > h1) };
}

const isSchemaOrgContext = (ctx) =>
  (typeof ctx === 'string' ? ctx : JSON.stringify(ctx ?? '')).includes('schema.org');

const hasType = (n) =>
  typeof n['@type'] === 'string' ||
  (Array.isArray(n['@type']) && n['@type'].some((t) => typeof t === 'string' && t));

function expandGraph(node) {
  if (!Array.isArray(node['@graph'])) return [node];
  const members = node['@graph']
    .filter((m) => m && typeof m === 'object')
    .map((m) => (m['@context'] === undefined && node['@context'] !== undefined
      ? { ...m, '@context': node['@context'] }
      : m));
  return hasType(node) ? [node, ...members] : members;
}

export function parseJsonLd(blocks) {
  const parsed = [];
  const errors = [];
  for (const b of blocks) {
    try {
      const v = JSON.parse(b);
      for (const node of Array.isArray(v) ? v : [v]) {
        if (node && typeof node === 'object') parsed.push(...expandGraph(node));
      }
    } catch (e) {
      errors.push(e.message.slice(0, 120));
    }
  }
  const schemaOrg = parsed.filter((n) => isSchemaOrgContext(n['@context']) && hasType(n));
  return { parsed, schemaOrg, errors };
}

const check = (id, weight, pass, detail, fix) => ({ id, weight, pass: Boolean(pass), detail, ...(pass ? {} : { fix }) });

const signal = (id, label, present, detail, fix) => ({ id, label, present: Boolean(present), detail, ...(present ? {} : { fix }) });

export const V2_WEIGHTS = {
  content_signals: 3,
  agent_card_current_path: 3,
  markdown_negotiation: 3,
  mcp_server_card: 2,
  api_catalog: 2,
  agent_skills: 2,
  web_bot_auth: 2,
};

export const SIGNAL_META = {
  content_signals: { label: 'Content Signals declared in robots.txt', fix: 'Add a Content-Signal line to robots.txt (contentsignals.org) stating how your content may be used: search, ai-input, ai-train. Roughly 4% of sites declare it, so it is a differentiator rather than a baseline — and pick the values deliberately, because the common default (ai-train=no) suits a publisher protecting an archive and not everyone is one.' },
  agent_card_current_path: { label: 'A2A card at the 1.0 path', fix: 'A2A 1.0 reads /.well-known/agent-card.json; /.well-known/agent.json is the pre-0.3 path a 1.0 client never looks at. Serve the same document at both while the installed base catches up.' },
  mcp_server_card: { label: 'MCP server card published', fix: 'If you run an MCP server, publish a server card so clients can find it without being handed a URL. The specs disagree on the path — SEP-2127 says /.well-known/mcp.json, Cloudflare reads /.well-known/mcp/server-card.json — so serve both.' },
  api_catalog: { label: 'API catalog (RFC 9727)', fix: 'Publish an RFC 9727 API catalog at /.well-known/api-catalog: a linkset pointing at your OpenAPI description and endpoints, served as application/linkset+json. It states nothing new if you already publish OpenAPI — it states it where a machine is specified to look.' },
  agent_skills: { label: 'Agent Skills index', fix: 'Publish an Agent Skills index at /.well-known/agent-skills/index.json describing what an agent can accomplish here, so it need not read your docs to find out.' },
  markdown_negotiation: { label: 'Serves markdown to callers that ask for it', fix: 'Answer Accept: text/markdown with a markdown twin of the page. An agent parsing your HTML is guessing at which parts are content; markdown removes the guess, and it costs one content-negotiation branch.' },
  web_bot_auth: { label: 'Web Bot Auth key directory', fix: 'Publish Ed25519 keys at /.well-known/http-message-signatures-directory (RFC 9421 web-bot-auth) so callers can verify your responses, and so you can tell a signed agent from an anonymous scraper.' },
};

export const CHECK_SETS = ['v1', 'v2'];
export const DEFAULT_CHECK_SET = 'v2';

export const resolveCheckSet = (v) => (CHECK_SETS.includes(v) ? v : DEFAULT_CHECK_SET);

export function contentSignalsIn(robotsBody) {
  if (typeof robotsBody !== 'string') return null;
  const line = robotsBody.split(/\r?\n/).find((l) => /^\s*content-signal\s*:/i.test(l));
  if (!line) return null;
  return line.split(':').slice(1).join(':').trim();
}

export const CHECK_META = {
  llms_txt: { weight: 15, fix: 'Publish /llms.txt: an H1 with the site name, a > blockquote summary, then linked sections of the pages agents should read.' },
  llms_txt_summary: { weight: 5, fix: 'Add a one-paragraph "> " blockquote directly under the H1 — it is what agents quote when describing you.' },
  llms_full_txt: { weight: 5, fix: 'Publish /llms-full.txt with your full content inlined, so an agent can load everything in one fetch.' },
  robots_txt: { weight: 5, fix: 'Publish /robots.txt — its absence is ambiguous, and some crawlers treat ambiguity as disallow.' },
  ai_crawlers_allowed: { weight: 10, fix: 'Remove the Disallow: / rules for the AI user-agents you want to be cited by, or name them with Allow: /.' },
  sitemap: { weight: 8, fix: 'Publish /sitemap.xml and reference it from robots.txt with a Sitemap: line.' },
  json_ld: { weight: 15, fix: 'Add a <script type="application/ld+json"> block with @context https://schema.org and a concrete @type (Organization, SoftwareApplication, Product...).' },
  title_and_description: { weight: 7, fix: 'Give every page a <title> and a <meta name="description"> — they are the cheapest signal an extractor has.' },
  open_graph: { weight: 7, fix: 'Add og:title, og:description and og:image — agents reuse them when they surface you in a card.' },
  canonical: { weight: 5, fix: 'Add <link rel="canonical"> so duplicate URLs collapse to one citable address.' },
  machine_alternates: { weight: 8, fix: 'Add <link rel="alternate" type="application/json"> (and text/markdown) pointing at machine-readable versions of the page.' },
  agent_card: { weight: 10, fix: 'Publish an agent card at /.well-known/agent-card.json describing your callable interfaces (A2A 1.0) — this is what turns a page into a tool. Serve the same document at /.well-known/agent.json too, for clients written before the path moved.' },
  https: { weight: 5, fix: 'Serve over HTTPS; several crawlers will not follow an http:// origin at all.' },
};

export const CHECK_LABELS = {
  llms_txt: 'llms.txt published',
  llms_txt_summary: 'llms.txt has a title and summary',
  llms_full_txt: 'llms-full.txt published',
  robots_txt: 'robots.txt published',
  ai_crawlers_allowed: 'AI crawlers not blocked',
  sitemap: 'sitemap.xml published',
  json_ld: 'schema.org JSON-LD on the page',
  title_and_description: 'title and meta description',
  open_graph: 'Open Graph tags',
  canonical: 'canonical URL declared',
  machine_alternates: 'machine-readable alternates advertised',
  agent_card: 'agent card at /.well-known/agent-card.json',
  https: 'served over HTTPS',
};

export function letterGrade(score) {
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  if (score >= 45) return 'E';
  return 'F';
}

export const SNIPPETS = {
  llms_txt: `# /llms.txt  — publish at {{ORIGIN}}/llms.txt

# Your Product Name

> One sentence on what this is and who it is for.

## Docs
- [Getting started]({{ORIGIN}}/docs/start): what it says on the tin.
- [API reference]({{ORIGIN}}/docs/api): endpoints, auth, limits.

## Contact
- [Email](mailto:you@example.com)`,

  llms_txt_summary: `# /llms.txt must open with an H1 and a blockquote summary:

# Your Product Name

> One sentence on what this is and who it is for.

# ...then your linked sections. Agents read the blockquote first.`,

  llms_full_txt: `# /llms-full.txt — the same content as llms.txt but expanded:
# full prose for each section instead of links, so an agent can answer
# questions without fetching every page. Concatenate your key docs.`,

  robots_txt: `# /robots.txt
User-agent: *
Allow: /

Sitemap: {{ORIGIN}}/sitemap.xml`,

  ai_crawlers_allowed: `# /robots.txt — allow the AI crawlers explicitly. A bare
# "User-agent: * / Disallow: /" hides you from every assistant.
User-agent: GPTBot
Allow: /

User-agent: OAI-SearchBot
Allow: /

User-agent: ClaudeBot
Allow: /

User-agent: Claude-User
Allow: /

User-agent: PerplexityBot
Allow: /

User-agent: Google-Extended
Allow: /`,

  sitemap: `<?xml version="1.0" encoding="UTF-8"?>
<!-- /sitemap.xml -->
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>{{ORIGIN}}/</loc></url>
  <!-- one <url><loc> per page you want read -->
</urlset>`,

  json_ld: `<!-- in <head> -->
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  "name": "Your Product Name",
  "url": "{{ORIGIN}}/",
  "description": "One sentence on what it does.",
  "applicationCategory": "BusinessApplication",
  "offers": { "@type": "Offer", "price": "0", "priceCurrency": "USD" }
}
</script>`,

  title_and_description: `<!-- in <head> -->
<title>Your Product — what it does in five words</title>
<meta name="description" content="One sentence, under 160 characters, that answers what this is and who it is for.">`,

  open_graph: `<!-- in <head> -->
<meta property="og:type" content="website">
<meta property="og:title" content="Your Product — what it does">
<meta property="og:description" content="One sentence on what this is.">
<meta property="og:url" content="{{ORIGIN}}/">
<meta property="og:image" content="{{ORIGIN}}/og.png">`,

  canonical: `<!-- in <head>. Must be the URL that actually serves 200, not a redirect. -->
<link rel="canonical" href="{{ORIGIN}}/">`,

  machine_alternates: `<!-- in <head>: point agents at the machine-readable twin of each page -->
<link rel="alternate" type="text/markdown" href="{{ORIGIN}}/llms.txt" title="llms.txt">
<link rel="alternate" type="application/json" href="{{ORIGIN}}/api/index.json" title="JSON API">

<!-- ...and/or as a response header, which agents see without parsing HTML: -->
Link: <{{ORIGIN}}/llms.txt>; rel="alternate"; type="text/markdown"`,

  agent_card: `{
  "_comment": "publish at {{ORIGIN}}/.well-known/agent-card.json (A2A 1.0), and at {{ORIGIN}}/.well-known/agent.json for pre-0.3 clients",
  "name": "Your Product",
  "description": "One sentence on what it does.",
  "url": "{{ORIGIN}}/",
  "provider": { "organization": "Your Company", "url": "{{ORIGIN}}/" },
  "version": "1.0.0",
  "capabilities": { "streaming": false },
  "defaultInputModes": ["text/plain"],
  "defaultOutputModes": ["application/json"],
  "skills": [{
    "id": "example",
    "name": "Example skill",
    "description": "What an agent can ask this service to do.",
    "tags": ["example"]
  }]
}`,
};

export function snippetFor(id, origin) {
  const template = SNIPPETS[id];
  const cleanOrigin = origin.replace(/\/+$/, '');
  return template ? template.replaceAll('{{ORIGIN}}', () => cleanOrigin) : null;
}

export const SCORE_INTERPRETATION = 'This score measures coverage of a published technical checklist. It does not measure AI visibility, referrals, content understanding or successful agent tasks. Optional service interfaces may not apply to your site; missing them still affects this fixed checklist.';

export const CHECK_CONTEXT = {
  agent_card: 'For sites offering an A2A agent service. A content-only site does not need to invent one.',
  agent_card_current_path: 'For sites offering an A2A agent service. Publish only capabilities you actually provide.',
  mcp_server_card: 'For sites offering an MCP server. A content-only site does not need an MCP interface.',
  api_catalog: 'For sites publishing APIs. Do not advertise endpoints you do not provide.',
  agent_skills: 'For sites offering reusable agent instructions. Optional for a content-only site.',
  web_bot_auth: 'For sites supporting signed machine requests or responses. This is not a prerequisite for reading public content.',
};

export function scoreDescription(score) {
  return score >= 80 ? 'high checklist coverage'
    : score >= 55 ? 'partial checklist coverage'
      : score >= 30 ? 'low checklist coverage' : 'very low checklist coverage';
}

export function scoreChecks(checks) {
  const weightOf = (c) => (Number.isFinite(c.weight) ? c.weight : 0);
  const totalWeight = checks.reduce((sum, c) => sum + weightOf(c), 0);
  const earned = checks.reduce((sum, c) => sum + (c.pass ? weightOf(c) : 0), 0);
  const score = totalWeight ? Math.round((earned / totalWeight) * 100) : 0;
  const grade = scoreDescription(score);
  return { score, grade };
}

function jsonDoc(res) {
  if (!res?.ok) return { ok: false, soft404: false };
  if (res.truncated) {
    const isJson = /json/i.test(res.type ?? '');
    return { ok: isJson, soft404: !isJson };
  }
  try {
    const parsed = JSON.parse(res.body ?? '');
    const ok = parsed !== null && typeof parsed === 'object';
    return { ok, soft404: !ok };
  } catch {
    return { ok: false, soft404: true };
  }
}

const missing = (doc, path) => (doc.soft404
  ? `${path} answers 200 but is not JSON — a catch-all is serving a page there, not a document`
  : `no ${path}`);

export async function auditUrl(target, fetchImpl = fetch, signHeaders = null, checkSet = DEFAULT_CHECK_SET) {
  const set = resolveCheckSet(checkSet);
  const { origin, pathname, search } = new URL(target);
  const auditedPath = pathname + search;
  const at = (p) => new URL(p, origin).toString();
  const one = (url, opts = {}) => get(url, { ...opts, fetchImpl, signHeaders });

  const [home, llms, llmsFull, robots, sitemap, agentCard, wellKnown, agentsJson,
    apiCatalog, mcpCard, mcpServerCard, agentSkills, botAuthDir, markdownAlt] = await Promise.all([
    one(target),
    one(at('/llms.txt')),
    one(at('/llms-full.txt'), { maxBytes: 4096 }),
    one(at('/robots.txt'), { maxBytes: 64 * 1024 }),
    one(at('/sitemap.xml'), { maxBytes: 4096 }),
    one(at('/.well-known/agent-card.json'), { maxBytes: 32 * 1024 }),
    one(at('/.well-known/agent.json'), { maxBytes: 32 * 1024 }),
    one(at('/agents.json'), { maxBytes: 32 * 1024 }),
    one(at('/.well-known/api-catalog'), { maxBytes: 32 * 1024 }),
    one(at('/.well-known/mcp.json'), { maxBytes: 32 * 1024 }),
    one(at('/.well-known/mcp/server-card.json'), { maxBytes: 32 * 1024 }),
    one(at('/.well-known/agent-skills/index.json'), { maxBytes: 32 * 1024 }),
    one(at('/.well-known/http-message-signatures-directory'), { maxBytes: 32 * 1024 }),
    one(target, { accept: 'text/markdown', maxBytes: 1024 }),
  ]);

  const cardDoc = jsonDoc(agentCard);
  const legacyCardDoc = jsonDoc(wellKnown);
  const agentsJsonDoc = jsonDoc(agentsJson);
  const apiCatalogDoc = jsonDoc(apiCatalog);
  const mcpCardDoc = jsonDoc(mcpCard);
  const mcpServerCardDoc = jsonDoc(mcpServerCard);
  const agentSkillsDoc = jsonDoc(agentSkills);
  const botAuthDoc = jsonDoc(botAuthDir);


  if (!home.ok) {
    return {
      ok: false,
      code: 'target_unreachable',
      error: `could not fetch ${target}: ${home.error ?? `HTTP ${home.status}`}`,
    };
  }

  const head = await readHead(home.body, home.url ?? target);
  const ld = parseJsonLd(head.jsonLd);
  const llmsShape = llms.ok ? llmsTxtShape(llms.body) : { hasH1: false, hasSummary: false };
  const blockedAgents = robots.ok
    ? robotsBlockedAgents(robots.body, AI_CRAWLER_AGENTS, auditedPath)
    : [];
  const machineAlternates = head.alternates.filter((a) =>
    a.type.includes('json') || a.type.includes('markdown') || a.type.includes('plain'));
  const sitemapInRobots = robots.ok && /^\s*sitemap\s*:/im.test(robots.body);

  const checks = [
    check('llms_txt', CHECK_META.llms_txt.weight, llms.ok && llmsShape.hasH1,
      llms.ok ? `/llms.txt returned HTTP ${llms.status}${llmsShape.hasH1 ? '' : ' but has no H1 title line'}` : `/llms.txt not found (HTTP ${llms.status || home.error})`,
      'Publish /llms.txt: an H1 with the site name, a > blockquote summary, then linked sections of the pages agents should read.'),
    check('llms_txt_summary', CHECK_META.llms_txt_summary.weight, llms.ok && llmsShape.hasSummary,
      llmsShape.hasSummary ? '/llms.txt has a blockquote summary' : '/llms.txt has no "> summary" line',
      'Add a one-paragraph "> " blockquote directly under the H1 — it is what agents quote when describing you.'),
    check('llms_full_txt', CHECK_META.llms_full_txt.weight, llmsFull.ok,
      llmsFull.ok ? '/llms-full.txt is available' : '/llms-full.txt not found',
      'Publish /llms-full.txt with your full content inlined, so an agent can load everything in one fetch.'),
    check('robots_txt', CHECK_META.robots_txt.weight, robots.ok,
      robots.ok ? `/robots.txt returned HTTP ${robots.status}` : '/robots.txt not found',
      'Publish /robots.txt — its absence is ambiguous, and some crawlers treat ambiguity as disallow.'),
    check('ai_crawlers_allowed', CHECK_META.ai_crawlers_allowed.weight, robots.ok && blockedAgents.length === 0,
      blockedAgents.length ? `robots.txt blocks: ${blockedAgents.join(', ')}` : 'no AI crawler is blocked by robots.txt',
      'Remove the Disallow: / rules for the AI user-agents you want to be cited by, or name them with Allow: /.'),
    check('sitemap', CHECK_META.sitemap.weight, sitemap.ok || sitemapInRobots,
      sitemap.ok ? '/sitemap.xml is available' : (sitemapInRobots ? 'sitemap declared in robots.txt' : 'no sitemap found'),
      'Publish /sitemap.xml and reference it from robots.txt with a Sitemap: line.'),
    check('json_ld', CHECK_META.json_ld.weight, ld.schemaOrg.length > 0,
      ld.schemaOrg.length
        ? `${ld.schemaOrg.length} schema.org JSON-LD node(s): ${ld.schemaOrg.flatMap((n) => n['@type']).join(', ')}`
        : (ld.errors.length ? `JSON-LD present but failed to parse: ${ld.errors[0]}` : 'no schema.org JSON-LD found'),
      'Add a <script type="application/ld+json"> block with @context https://schema.org and a concrete @type (Organization, SoftwareApplication, Product...).'),
    check('title_and_description', CHECK_META.title_and_description.weight, head.title.length > 0 && head.description.length > 0,
      `title: ${head.title ? `"${head.title.slice(0, 60)}"` : 'missing'} · meta description: ${head.description ? 'present' : 'missing'}`,
      'Give every page a <title> and a <meta name="description"> — they are the cheapest signal an extractor has.'),
    check('open_graph', CHECK_META.open_graph.weight, Boolean(head.og.title && head.og.description && head.og.image),
      `og:title ${head.og.title ? 'yes' : 'no'} · og:description ${head.og.description ? 'yes' : 'no'} · og:image ${head.og.image ? 'yes' : 'no'}`,
      'Add og:title, og:description and og:image — agents reuse them when they surface you in a card.'),
    check('canonical', CHECK_META.canonical.weight, Boolean(head.canonical),
      head.canonical ? `canonical: ${head.canonical}` : 'no rel=canonical link',
      'Add <link rel="canonical"> so duplicate URLs collapse to one citable address.'),
    check('machine_alternates', CHECK_META.machine_alternates.weight, machineAlternates.length > 0,
      machineAlternates.length
        ? `${machineAlternates.length} machine-readable alternate(s): ${machineAlternates.map((a) => a.type || 'untyped').join(', ')}`
        : 'no rel=alternate link to a JSON or Markdown representation',
      'Add <link rel="alternate" type="application/json"> (and text/markdown) pointing at machine-readable versions of the page.'),
    check('agent_card', CHECK_META.agent_card.weight, cardDoc.ok || legacyCardDoc.ok || agentsJsonDoc.ok,
      cardDoc.ok ? '/.well-known/agent-card.json is available'
        : (legacyCardDoc.ok ? '/.well-known/agent.json is available — the pre-0.3 path; A2A 1.0 clients look at /.well-known/agent-card.json'
          : (agentsJsonDoc.ok ? '/agents.json is available'
            : (cardDoc.soft404 || legacyCardDoc.soft404 || agentsJsonDoc.soft404
              ? 'the agent card paths answer 200 but return a page, not JSON — a catch-all is serving them'
              : 'no agent card at /.well-known/agent-card.json, /.well-known/agent.json or /agents.json'))),
      'Publish an agent card at /.well-known/agent-card.json describing your callable interfaces (A2A 1.0) — this is what turns a page into a tool. Serve the same document at /.well-known/agent.json too, for clients written before the path moved.'),
    check('https', CHECK_META.https.weight, new URL(home.url ?? target).protocol === 'https:',
      `served over ${new URL(home.url ?? target).protocol.replace(':', '')}`,
      'Serve over HTTPS; several crawlers will not follow an http:// origin at all.'),
  ];

  const declaredSignals = contentSignalsIn(robots.ok ? robots.body : null);
  const signals = [
    signal('content_signals', SIGNAL_META.content_signals.label, declaredSignals !== null,
      declaredSignals !== null ? `robots.txt declares Content-Signal: ${declaredSignals}` : 'robots.txt carries no Content-Signal line',
      SIGNAL_META.content_signals.fix),
    signal('agent_card_current_path', SIGNAL_META.agent_card_current_path.label, cardDoc.ok,
      cardDoc.ok ? '/.well-known/agent-card.json is available'
        : (legacyCardDoc.ok ? 'a card exists at the pre-0.3 /.well-known/agent.json, but not at the 1.0 path'
          : missing(cardDoc, '/.well-known/agent-card.json')),
      SIGNAL_META.agent_card_current_path.fix),
    signal('mcp_server_card', SIGNAL_META.mcp_server_card.label, mcpCardDoc.ok || mcpServerCardDoc.ok,
      mcpCardDoc.ok || mcpServerCardDoc.ok
        ? `MCP server card at ${mcpCardDoc.ok ? '/.well-known/mcp.json' : ''}${mcpCardDoc.ok && mcpServerCardDoc.ok ? ' and ' : ''}${mcpServerCardDoc.ok ? '/.well-known/mcp/server-card.json' : ''}`
        : (mcpCardDoc.soft404 || mcpServerCardDoc.soft404
          ? 'the MCP card paths answer 200 but return a page, not JSON — a catch-all is serving them'
          : 'no MCP server card at /.well-known/mcp.json or /.well-known/mcp/server-card.json'),
      SIGNAL_META.mcp_server_card.fix),
    signal('api_catalog', SIGNAL_META.api_catalog.label, apiCatalogDoc.ok,
      apiCatalogDoc.ok ? '/.well-known/api-catalog is available' : missing(apiCatalogDoc, '/.well-known/api-catalog'),
      SIGNAL_META.api_catalog.fix),
    signal('agent_skills', SIGNAL_META.agent_skills.label, agentSkillsDoc.ok,
      agentSkillsDoc.ok ? '/.well-known/agent-skills/index.json is available' : missing(agentSkillsDoc, '/.well-known/agent-skills/index.json'),
      SIGNAL_META.agent_skills.fix),
    signal('markdown_negotiation', SIGNAL_META.markdown_negotiation.label,
      markdownAlt.ok && /markdown/i.test(markdownAlt.type ?? ''),
      markdownAlt.ok && /markdown/i.test(markdownAlt.type ?? '')
        ? `Accept: text/markdown returns ${markdownAlt.type}`
        : `Accept: text/markdown returns ${markdownAlt.type ?? 'no content-type'} — the Accept header is ignored`,
      SIGNAL_META.markdown_negotiation.fix),
    signal('web_bot_auth', SIGNAL_META.web_bot_auth.label, botAuthDoc.ok,
      botAuthDoc.ok ? '/.well-known/http-message-signatures-directory is available' : missing(botAuthDoc, '/.well-known/http-message-signatures-directory'),
      SIGNAL_META.web_bot_auth.fix),
  ];

  const promoted = set === 'v2'
    ? signals.map((s) => ({
      id: s.id,
      label: s.label,
      weight: V2_WEIGHTS[s.id] ?? 0,
      pass: s.present,
      detail: s.detail,
      ...(s.present ? {} : { fix: s.fix }),
    }))
    : [];
  const scored = [...checks, ...promoted];

  const { score, grade } = scoreChecks(scored);
  const failing = scored.filter((c) => !c.pass).sort((a, b) => b.weight - a.weight);

  return {
    ok: true,
    url: home.url ?? target,
    audited_at: new Date().toISOString(),
    score,
    max_score: 100,
    check_set: set,
    letter: letterGrade(score),
    grade,
    interpretation: SCORE_INTERPRETATION,
    passed: scored.filter((c) => c.pass).length,
    total_checks: scored.length,
    checks: scored.map((c) => ({
      ...c,
      label: c.label ?? CHECK_LABELS[c.id] ?? c.id,
      applicability: CHECK_CONTEXT[c.id] ?? 'Site information and access: assess this finding against your intended audience and publishing policy.',
      ...(c.pass ? {} : { snippet: snippetFor(c.id, origin) }),
    })),
    next_steps: failing.map((c) => ({
      check: c.id,
      label: c.label ?? CHECK_LABELS[c.id] ?? c.id,
      weight: c.weight,
      fix: c.fix,
      snippet: snippetFor(c.id, origin),
    })),
    signals: {
      $comment: set === 'v2'
        ? 'Emerging 2026 agent-readiness surfaces. Under check set v2 these are scored, at weights below every 2025 check — adoption is still tiny, so missing one is normal rather than negligent, and it costs less than missing llms.txt. They also appear in `checks`.'
        : 'Emerging 2026 agent-readiness surfaces. Under check set v1 these are detected and reported but deliberately not scored, so no grade produced by the 2025 checklist can move.',
      scored: set === 'v2',
      detected: signals.filter((s) => s.present).length,
      total: signals.length,
      items: signals.map((s) => ({ ...s, weight: set === 'v2' ? (V2_WEIGHTS[s.id] ?? 0) : 0 })),
    },
  };
}

export function parseAuditRequest(obj) {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return { error: 'body must be a JSON object like {"url": "https://example.com"}' };
  }
  const err = urlError(obj.url, 'url');
  if (err) return { error: err };
  return { url: obj.url, checkSet: resolveCheckSet(obj.checks) };
}

export const __testing = { jsonDoc, missing, robotsBlockedAgents, llmsTxtShape, parseJsonLd, AI_CRAWLER_AGENTS, scoreChecks, signal, V2_WEIGHTS, resolveCheckSet, get };
