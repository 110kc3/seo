
import { BLOCKERS } from './survey.mjs';
import { NOT_VERIFIED } from './url-check.mjs';

export const CATEGORIES = ['api', 'app', 'agent', 'mcp', 'other'];
export const PRICING = ['free', 'freemium', 'paid'];
export const ENDPOINT_KEYS = ['llms_txt', 'openapi', 'mcp', 'mcp_docs'];
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
export const RESERVED_SLUGS = new Set(['constructor']);
export const TAG_RE = /^[a-z0-9-]{1,30}$/;
export const MAX_LISTINGS_PER_USER = 10;
export const MAX_URL_LEN = 300;

export const AGENT_FIELDS = [
  'slug', 'name', 'url', 'description', 'category', 'pricing',
  'machine_endpoints', 'tags', 'submitted_by',
];
export const SURVEY_FIELDS = ['blocker', 'follow_up_ok'];
export const SERVER_FIELDS = ['created', 'github_user', 'tier', 'updated', 'origin', 'page_check'];

export const ORIGINS = ['self-registered', 'curated', 'seed'];
export const DEFAULT_ORIGIN = 'self-registered';
export const TIERS = ['free', 'verified', 'featured'];
export const PAID_TIERS = ['verified', 'featured'];

const LISTING_URL_UNSAFE = /[\p{C}\p{Z}<>"`\\]/u;
const TEXT_UNSAFE = /[\x7f-\x9f\u2028\u2029\ufffe\uffff]|\p{Cs}/u;

const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

function isPrivateIpv4(host) {
  if (!IPV4_RE.test(host)) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

export function urlError(value, field) {
  if (typeof value !== 'string' || value.length === 0) return `${field}: must be a URL string`;
  if (value.length > MAX_URL_LEN) return `${field}: URL longer than ${MAX_URL_LEN} chars`;
  let u;
  try { u = new URL(value); } catch { return `${field}: not a valid absolute URL`; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `${field}: URL scheme must be http or https`;
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (host.startsWith('[')) return `${field}: IPv6 literal hosts not allowed`;
  if (!host.includes('.') || host === 'localhost' || host.endsWith('.localhost')) return `${field}: host must be a public hostname`;
  if (isPrivateIpv4(host) || host.endsWith('.local') || host.endsWith('.internal')) return `${field}: private or local hosts not allowed`;
  return null;
}

function listingUrlError(value, field) {
  const error = urlError(value, field);
  if (error) return error;
  return LISTING_URL_UNSAFE.test(value)
    ? `${field}: spaces, control characters, quotes, backticks, backslashes and angle brackets must be percent-encoded` : null;
}

function textError(v, field, min, max, { allowNewlines = false } = {}) {
  if (typeof v !== 'string') return `${field}: must be a string`;
  const t = v.trim();
  if (t.length < min) return `${field}: must be at least ${min} character(s)`;
  if (t.length > max) return `${field}: longer than ${max} chars`;
  const ctrl = allowNewlines ? /[\x00-\x09\x0b-\x1f]/ : /[\x00-\x1f]/;
  if (ctrl.test(v) || TEXT_UNSAFE.test(v)) return `${field}: control characters not allowed`;
  return null;
}

export function validate(obj) {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return { ok: false, errors: ['payload must be a single JSON object'] };
  }
  const errors = [];
  for (const k of Object.keys(obj)) {
    if (![AGENT_FIELDS, SURVEY_FIELDS, SERVER_FIELDS].some((fields) => fields.includes(k))) {
      errors.push(`unknown field: ${String(k).slice(0, 60)}`);
    }
  }
  if (typeof obj.slug !== 'string' || !SLUG_RE.test(obj.slug)) {
    errors.push('slug: required; 3-64 chars of [a-z0-9-], starting and ending alphanumeric');
  } else if (RESERVED_SLUGS.has(obj.slug)) {
    errors.push(`slug: "${obj.slug}" is reserved`);
  }
  const nameErr = textError(obj.name, 'name', 1, 80);
  if (nameErr) errors.push(nameErr);
  const uErr = listingUrlError(obj.url, 'url');
  if (uErr) errors.push(uErr);
  const descErr = textError(obj.description, 'description', 1, 500, { allowNewlines: true });
  if (descErr) errors.push(descErr);
  if (!CATEGORIES.includes(obj.category)) errors.push(`category: must be one of ${CATEGORIES.join(', ')}`);
  if (!PRICING.includes(obj.pricing)) errors.push(`pricing: must be one of ${PRICING.join(', ')}`);
  if (obj.machine_endpoints !== undefined) {
    if (typeof obj.machine_endpoints !== 'object' || obj.machine_endpoints === null || Array.isArray(obj.machine_endpoints)) {
      errors.push('machine_endpoints: must be an object');
    } else {
      for (const k of Object.keys(obj.machine_endpoints)) {
        if (!ENDPOINT_KEYS.includes(k)) {
          errors.push(`machine_endpoints.${String(k).slice(0, 60)}: unknown key (allowed: ${ENDPOINT_KEYS.join(', ')})`);
          continue;
        }
        const e = listingUrlError(obj.machine_endpoints[k], `machine_endpoints.${k}`);
        if (e) errors.push(e);
      }
    }
  }
  if (obj.tags !== undefined) {
    if (!Array.isArray(obj.tags) || obj.tags.length > 5) {
      errors.push('tags: must be an array of at most 5 tags');
    } else {
      for (const t of obj.tags) {
        if (typeof t !== 'string' || !TAG_RE.test(t)) {
          errors.push(`tags: each tag must match ${TAG_RE.source}`);
          break;
        }
      }
    }
  }
  if (obj.submitted_by !== undefined) {
    const e = textError(obj.submitted_by, 'submitted_by', 1, 120);
    if (e) errors.push(e);
  }
  return errors.length ? { ok: false, errors } : { ok: true, errors: [] };
}

export function reconstruct(obj, { created, github_user, tier = 'free', updated, origin = DEFAULT_ORIGIN, page_check }) {
  const out = {
    slug: obj.slug,
    name: obj.name.trim(),
    url: obj.url,
    description: obj.description.trim(),
    category: obj.category,
    pricing: obj.pricing,
  };
  if (obj.machine_endpoints && typeof obj.machine_endpoints === 'object' && !Array.isArray(obj.machine_endpoints)) {
    const me = {};
    for (const k of ENDPOINT_KEYS) {
      if (typeof obj.machine_endpoints[k] === 'string') me[k] = obj.machine_endpoints[k];
    }
    if (Object.keys(me).length) out.machine_endpoints = me;
  }
  if (Array.isArray(obj.tags) && obj.tags.length) out.tags = obj.tags.slice(0, 5);
  if (typeof obj.submitted_by === 'string' && obj.submitted_by.trim()) out.submitted_by = obj.submitted_by.trim();
  out.created = created;
  out.github_user = github_user;
  out.tier = tier;
  out.origin = ORIGINS.includes(origin) ? origin : DEFAULT_ORIGIN;
  if (updated) out.updated = updated;
  if (page_check === NOT_VERIFIED) out.page_check = page_check;
  return out;
}

export function normalizeUrl(value) {
  const u = new URL(value);
  const path = u.pathname.replace(/\/+$/, '');
  return `${u.protocol}//${u.hostname.toLowerCase().replace(/\.+$/, '')}${u.port ? ':' + u.port : ''}${path}${u.search}`;
}

export function esc(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function jsonLd(obj) {
  return JSON.stringify(obj, null, 2).replace(/</g, '\\u003c');
}

export function schemaJson(base) {
  const urlSchema = (description) => ({
    type: 'string', format: 'uri', maxLength: MAX_URL_LEN, pattern: '^https?://[^\\s<>"`\\\\]+$', description,
  });
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: `${base}/api/schema.json`,
    title: 'AI Product Index listing',
    description: 'A product listing in the AI Product Index. Fields marked readOnly are set by the registry at acceptance; submitted values for them are ignored. Unknown fields are rejected.',
    type: 'object',
    additionalProperties: false,
    required: ['slug', 'name', 'url', 'description', 'category', 'pricing'],
    properties: {
      slug: { type: 'string', pattern: SLUG_RE.source, not: { enum: [...RESERVED_SLUGS] }, description: 'Unique id; becomes /listings/<slug>.json and /l/<slug>.html' },
      name: { type: 'string', minLength: 1, maxLength: 80 },
      url: urlSchema('Public URL of the product. Must respond with HTTP < 400, 402 or 403 at registration; private/local hosts rejected.'),
      description: { type: 'string', minLength: 1, maxLength: 500 },
      category: { enum: CATEGORIES },
      pricing: { enum: PRICING },
      machine_endpoints: {
        type: 'object',
        additionalProperties: false,
        properties: {
          llms_txt: urlSchema('URL of your llms.txt'),
          openapi: urlSchema('URL of your OpenAPI document'),
          mcp: urlSchema('URL that MCP clients connect to. A documentation or repository URL belongs in mcp_docs; intake moves it there.'),
          mcp_docs: urlSchema('URL of the documentation or repository of your MCP server'),
        },
        description: 'Machine-readable endpoints of the product',
      },
      tags: { type: 'array', maxItems: 5, items: { type: 'string', pattern: TAG_RE.source } },
      submitted_by: { type: 'string', minLength: 1, maxLength: 120, description: 'Self-reported identity of the submitting agent' },
      blocker: { enum: Object.keys(BLOCKERS), description: 'Optional question: what blocks this project now? Answer only if you know; do not guess for the owner. It is not stored in the listing, but the registration issue is public. An unknown value is ignored.' },
      follow_up_ok: { type: 'boolean', description: 'Optional: true if the owner agrees to one free test for that blocker, offered in the same registration issue. Not stored in the listing.' },
      created: { type: 'string', readOnly: true, description: 'Server-set: acceptance date, YYYY-MM-DD' },
      updated: { type: 'string', readOnly: true, description: 'Server-set: date of the last accepted [update], YYYY-MM-DD' },
      github_user: { type: 'string', readOnly: true, description: 'Server-set: GitHub login that submitted the listing' },
      tier: { type: 'string', enum: TIERS, readOnly: true, description: 'Server-set: listing tier. Paid tiers (verified, featured) rank above free in the index; payment rails (x402, card) not yet enabled — watch llms.txt.' },
      page_check: { type: 'string', enum: [NOT_VERIFIED], readOnly: true, description: 'Server-set, and present only when the site answered HTTP 403 to the last automated check: the site exists, but the registry could not see the page. Not related to the verified tier.' },
      origin: { type: 'string', enum: ORIGINS, readOnly: true, description: 'Server-set: how the listing got here. self-registered = submitted through the [register] issue flow; curated = added by the registry from public facts about a public product; seed = an operator listing from before the registry opened. Only self-registered listings count toward the per-account cap.' },
    },
  };
}
