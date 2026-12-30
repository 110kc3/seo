import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withoutListingText } from './listing-text.mjs';
import { readFile, readdir } from 'node:fs/promises';
import { readCatalogEndpoints } from './catalog-parts.mjs';
import { MAX_ASSET_BYTES } from './asset-sizes.mjs';

import { classifyUserAgent, classifyPath } from '../worker/classify.js';
import { alternatesFor, negotiate, alternateContentType } from '../worker/negotiate.js';
import { paymentRequirements, paymentRequirementsV1, requirePayment, attachSettlement, __testing as x402 } from '../worker/x402.js';
import { auditUrl, parseAuditRequest, __testing as audit } from '../worker/audit.js';
import { __testing as stats } from '../worker/stats.js';
import { serializeSearchIndex } from '../worker/catalog-text.js';
import { resolveX402, needsCdpAuth } from './x402-config.mjs';
import { createCdpAuthHeader, facilitatorHeaders } from '../worker/cdp-auth.js';
import { handleRevenue, authorizeDashboard, sessionCookie, __testing as revenue } from '../worker/revenue.js';
import { __testing as worker } from '../worker/index.js';
import { CHECK_LABELS, letterGrade, snippetFor } from '../worker/audit.js';
import { handleScore, freeView, __testing as score } from '../worker/score.js';
import { signResponse, keyDirectory, botAuthHeaders, signatureBase, contentDigest, signingKey, DIRECTORY_PATH, __testing as sign } from '../worker/signing.js';
import { handleBadge, badgeSvg, __testing as badge } from '../worker/badge.js';
import { searchListings, handleSearch, handleAsk, handleMcp, handleCatalogSearch, mcpTools, __testing as discovery } from '../worker/discovery.js';
import cfgFile from '../site.config.json' with { type: 'json' };

const BASE = cfgFile.base.replace(/\/+$/, '');


test('classifyUserAgent separates AI crawlers from action-taking agents', () => {
  assert.equal(classifyUserAgent('Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)'), 'ai_crawler');
  assert.equal(classifyUserAgent('ClaudeBot/1.0'), 'ai_crawler');
  assert.equal(classifyUserAgent('langchain/0.3.1 python-requests/2.32'), 'ai_agent');
  assert.equal(classifyUserAgent('claude-code/2.0'), 'ai_agent');
  assert.equal(classifyUserAgent('ai-product-index-mcp'), 'own');
  assert.equal(classifyUserAgent('Googlebot/2.1'), 'classic_bot');
  assert.equal(classifyUserAgent('curl/8.5.0'), 'script');
  assert.equal(classifyUserAgent(''), 'unknown');
  assert.equal(classifyUserAgent(undefined), 'unknown');
});

test('classifyUserAgent recognises real browsers but not bare Mozilla claims', () => {
  assert.equal(
    classifyUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'),
    'browser',
  );
  assert.equal(classifyUserAgent('Mozilla/5.0'), 'other');
});

test('an agent stack embedding a vendor token is counted as an agent, not a crawler', () => {
  assert.equal(classifyUserAgent('anthropic-sdk-python/0.40 anthropic-ai'), 'ai_agent');
});

test('classifyPath buckets paths into a stable set', () => {
  assert.equal(classifyPath('/'), 'home');
  assert.equal(classifyPath('/llms.txt'), 'llms_txt');
  assert.equal(classifyPath('/l/my-product.html'), 'listing_page');
  assert.equal(classifyPath('/listings/my-product.json'), 'listing_json');
  assert.equal(classifyPath('/api/index.json'), 'api');
  assert.equal(classifyPath('/api/audit'), 'audit');
  assert.equal(classifyPath('/api/score'), 'score_free');
  assert.equal(classifyPath('/dashboard'), 'dashboard');
  assert.equal(classifyPath('/api/liveness'), 'liveness');
  assert.equal(classifyPath('/api/route'), 'route');
  assert.equal(classifyPath('/', { apex: true }), 'apex_home');
  assert.equal(classifyPath('/index.html', { apex: true }), 'apex_home');
  assert.equal(classifyPath('/report.html', { apex: true }), 'other',
    'only the root is the portfolio page; every other apex path is a redirect');
  assert.equal(classifyPath('/dashboard.html'), 'dashboard');
  assert.equal(classifyPath('/.well-known/agent.json'), 'agent_card');
  assert.equal(classifyPath('/.well-known/http-message-signatures-directory'), 'sig_directory');
  assert.equal(classifyPath('/badge.svg'), 'badge');
  assert.equal(classifyPath('/nope'), 'other');
});


test('negotiate serves data representations to agents', () => {
  assert.equal(negotiate('/', 'application/json'), '/api/index.json');
  assert.equal(negotiate('/index.html', 'application/json'), '/api/index.json');
  assert.equal(negotiate('/', 'text/markdown'), '/llms-full.txt');
  assert.equal(negotiate('/l/my-product.html', 'application/json'), '/listings/my-product.json');
});

test('negotiate leaves browsers alone', () => {
  assert.equal(negotiate('/', 'text/html,application/xhtml+xml,application/json;q=0.9'), null);
  assert.equal(negotiate('/', '*/*'), null);
  assert.equal(negotiate('/', null), null);
  assert.equal(negotiate('/assets/og.png', 'application/json'), null);
});

test('negotiate refuses slugs that are not valid slugs', () => {
  assert.equal(negotiate('/l/-bad-.html', 'application/json'), null);
  assert.equal(negotiate('/l/x.html', 'application/json'), null);
});

test('a negotiated markdown twin is labelled text/markdown, not text/plain', () => {
  assert.equal(alternateContentType('/llms-full.txt'), 'text/markdown; charset=utf-8');
  assert.equal(alternateContentType('/api/index.json'), null);
  assert.equal(alternateContentType('/listings/my-product.json'), null);
});

test('audit targets on our own alias hosts are canonicalized before fetching', () => {
  assert.equal(score.canonicalTarget('https://percall.dev/x?y=1', cfgFile), `${BASE}/x?y=1`);
  assert.equal(score.canonicalTarget('https://index.kc-it.pl/', cfgFile), `${BASE}/`);
  assert.equal(score.canonicalTarget('https://example.com/', cfgFile), 'https://example.com/');
  assert.ok(!(cfgFile.host_aliases ?? []).includes(new URL(cfgFile.base).host));
});

test('non-canonical hosts 308 to the canonical host, path and query intact', () => {
  const moved = worker.canonicalRedirect(new URL('https://index.kc-it.pl/api/audit?x=1'));
  assert.equal(moved.status, 308);
  assert.equal(moved.headers.get('location'), `${BASE}/api/audit?x=1`);
  assert.equal(worker.canonicalRedirect(new URL(`${BASE}/llms.txt`)), null);
});

test('decorate relabels only the negotiated response, and sends both agent headers', async () => {
  const url = new URL(`${BASE}/`);
  const asset = () => new Response('# llms\n', { status: 200, headers: { 'content-type': 'text/plain' } });

  const swapped = worker.decorate(asset(), url, '/llms-full.txt');
  assert.equal(swapped.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(swapped.headers.get('vary'), 'Accept');
  assert.equal(swapped.headers.get('x-agent-protocol'), `${BASE}/llms.txt`);
  assert.equal(swapped.headers.get('x-agent-welcome'), `${BASE}/llms.txt`);

  const plain = worker.decorate(asset(), url, null);
  assert.equal(plain.headers.get('content-type'), 'text/plain');

  const missing = worker.decorate(new Response('nope', { status: 404, headers: { 'content-type': 'text/html' } }), url, '/llms-full.txt');
  assert.equal(missing.headers.get('content-type'), 'text/html');
});

test('alternatesFor advertises the machine-readable twin of each path', () => {
  const home = alternatesFor(BASE, '/');
  assert.match(home, /api\/index\.json>; rel="alternate"; type="application\/json"/);
  assert.match(home, /openapi\.yaml>; rel="service-desc"/);

  const listing = alternatesFor(BASE, '/l/my-product.html');
  assert.match(listing, /listings\/my-product\.json/);

  const other = alternatesFor(BASE, '/assets/og.png');
  assert.match(other, /llms\.txt/);
  assert.doesNotMatch(other, /listings\//);
});


const CFG = {
  base: BASE,
  payments: {
    x402_address: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
    x402: {
      active: 'testnet',
      asset_name: 'USDC',
      asset_version: '2',
      max_timeout_seconds: 60,
      audit_price_atomic: '10000',
      verified_tier_price_atomic: '5000000',
      profiles: {
        testnet: {
          facilitator_url: 'https://x402.org/facilitator',
          auth: 'none',
          network: 'eip155:84532',
          asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
          rpc_url: 'https://sepolia.base.org',
          min_confirmations: 2,
        },
        mainnet: {
          facilitator_url: 'https://x402.org/facilitator',
          auth: 'none',
          network: 'eip155:8453',
          asset: '',
        },
        cdp: {
          facilitator_url: 'https://api.cdp.coinbase.com/platform/v2/x402',
          auth: 'cdp',
          network: 'eip155:8453',
          asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
        },
      },
    },
  },
};

const withRail = (name) => ({ ...CFG, payments: { ...CFG.payments, x402: { ...CFG.payments.x402, active: name } } });

test('paymentRequirements fails closed until a receiving address is set', () => {
  assert.equal(paymentRequirements({ payments: {} }, '10000'), null);
  const noAddress = { payments: { ...CFG.payments, x402_address: '' } };
  assert.equal(paymentRequirements(noAddress, '10000'), null);
  assert.equal(paymentRequirements(CFG, undefined), null);
});

test('a rail with an unverified asset address stays disabled', () => {
  assert.equal(paymentRequirements(withRail('mainnet'), '10000'), null);
  assert.equal(resolveX402(withRail('mainnet')), null);
});

test('resolveX402 selects the active profile and flattens it', () => {
  const testnet = resolveX402(CFG);
  assert.equal(testnet.rail, 'testnet');
  assert.equal(testnet.network, 'eip155:84532');
  assert.equal(testnet.auth, 'none');
  assert.equal(testnet.payTo, CFG.payments.x402_address);
  assert.equal(testnet.audit_price_atomic, '10000');

  const cdp = resolveX402(withRail('cdp'));
  assert.equal(cdp.network, 'eip155:8453');
  assert.ok(needsCdpAuth(cdp));
  assert.ok(!needsCdpAuth(testnet));

  assert.equal(resolveX402({ payments: { x402: { active: 'nope', profiles: {} } } }), null);
});

test('paymentRequirements emits a spec-shaped exact-scheme requirement', () => {
  const req = paymentRequirements(CFG, '10000');
  assert.deepEqual(req, {
    scheme: 'exact',
    network: 'eip155:84532',
    amount: '10000',
    asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
    maxTimeoutSeconds: 60,
    extra: { name: 'USDC', version: '2' },
  });
});

test('a profile overrides the shared EIP-712 asset name', () => {
  const cfg = withRail('cdp');
  cfg.payments.x402.profiles = {
    ...cfg.payments.x402.profiles,
    cdp: { ...cfg.payments.x402.profiles.cdp, asset_name: 'USD Coin' },
  };
  assert.equal(resolveX402(cfg).asset_name, 'USD Coin');
  assert.equal(paymentRequirements(cfg, '10000').extra.name, 'USD Coin');

  assert.equal(resolveX402(CFG).asset_name, 'USDC');
});

test('the real site.config.json rails are internally consistent', async () => {
  const cfg = JSON.parse(await readFile(new URL('../site.config.json', import.meta.url), 'utf8'));
  const x402cfg = cfg.payments.x402;

  for (const [name, profile] of Object.entries(x402cfg.profiles)) {
    if (!profile.asset) continue;
    assert.match(profile.asset, /^0x[0-9a-fA-F]{40}$/, `${name}.asset is not an address`);

    assert.ok(profile.asset_name, `${name} sets an asset but no explicit asset_name`);

    if (profile.network === 'eip155:8453') {
      assert.ok(
        !/^https:\/\/x402\.org\//.test(profile.facilitator_url),
        `${name} is a Base mainnet rail but points at the testnet-only x402.org facilitator`,
      );
    }
  }

  assert.ok(resolveX402(cfg), `the active rail "${x402cfg.active}" does not resolve`);
});

test('amounts compare numerically, not as strings', () => {
  assert.ok(x402.sameAmount('10000', '010000'));
  assert.ok(x402.sameAmount('10000', '10000'));
  assert.ok(!x402.sameAmount('9999', '10000'));
  assert.ok(!x402.sameAmount('1e5', '100000'));
  assert.ok(!x402.sameAmount(' 10000', '10000'));
  assert.ok(!x402.sameAmount('-10000', '10000'));
  assert.ok(!x402.sameAmount(10000, '10000'));
});

test('addresses compare case-insensitively (EIP-55 checksums)', () => {
  assert.ok(x402.sameAddress('0xABCdef0000000000000000000000000000000001', '0xabcdef0000000000000000000000000000000001'));
  assert.ok(!x402.sameAddress('0xabcdef0000000000000000000000000000000001', '0xabcdef0000000000000000000000000000000002'));
  assert.ok(!x402.sameAddress(null, '0xabc'));
});

test('payment headers round-trip through base64 JSON', () => {
  const payload = { x402Version: 2, accepted: { scheme: 'exact', amount: '10000' }, note: 'ünïcødé' };
  assert.deepEqual(x402.b64decode(x402.b64encode(payload)), payload);
});


const NONCE = `0x${'ab'.repeat(32)}`;
const RESOURCE = { url: `${BASE}/api/audit`, mimeType: 'application/json' };

function stubKv(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    async get(k) { return store.get(k) ?? null; },
    async put(k, v) { store.set(k, v); },
    async delete(k) { store.delete(k); },
  };
}

function validPayload(overrides = {}) {
  const accepted = { ...paymentRequirements(CFG, '10000'), ...(overrides.accepted ?? {}) };
  return {
    x402Version: 2,
    resource: RESOURCE,
    accepted,
    payload: {
      signature: `0x${'11'.repeat(65)}`,
      authorization: {
        from: '0x857b06519E91e3A54538791bDbb0E22373e36b66',
        to: accepted.payTo,
        value: accepted.amount,
        validAfter: '1740672089',
        validBefore: '1740672154',
        nonce: NONCE,
        ...(overrides.authorization ?? {}),
      },
    },
  };
}

const gate = (payload, { kv = stubKv(), cfg = CFG } = {}) => {
  const headers = payload === undefined ? {} : { 'PAYMENT-SIGNATURE': typeof payload === 'string' ? payload : x402.b64encode(payload) };
  const request = new Request(`${BASE}/api/audit`, { method: 'POST', headers });
  return requirePayment(request, { PAYMENTS: kv }, cfg, { amountAtomic: '10000', resource: RESOURCE });
};

test('an unpaid request answers 402 with machine-readable terms', async () => {
  const res = await gate(undefined);
  assert.equal(res.paid, false);
  assert.equal(res.response.status, 402);

  const required = x402.b64decode(res.response.headers.get('PAYMENT-REQUIRED'));
  assert.equal(required.x402Version, 2);
  assert.equal(required.accepts[0].payTo, CFG.payments.x402_address);
  assert.equal(required.accepts[0].amount, '10000');
  assert.equal(required.resource.url, RESOURCE.url);
});

test('the gate fails closed when no receiving address is configured', async () => {
  const res = await gate(undefined, { cfg: { ...CFG, payments: { ...CFG.payments, x402_address: '' } } });
  assert.equal(res.response.status, 503);
  assert.equal((await res.response.json()).code, 'payments_not_enabled');
});

test('a client cannot choose its own price or recipient', async () => {
  for (const overrides of [
    { accepted: { amount: '1' } },
    { accepted: { payTo: '0xdead000000000000000000000000000000000001' } },
    { accepted: { asset: '0xdead000000000000000000000000000000000002' } },
    { accepted: { network: 'eip155:1' } },
    { accepted: { scheme: 'upto' } },
  ]) {
    const res = await gate(validPayload(overrides));
    assert.equal(res.paid, false, `expected rejection for ${JSON.stringify(overrides)}`);
    assert.equal(res.response.status, 402);
  }
});

test('the authorization is checked independently of the accepted block', async () => {
  const wrongRecipient = await gate(validPayload({ authorization: { to: '0xdead000000000000000000000000000000000001' } }));
  assert.equal(wrongRecipient.paid, false);
  assert.match(await wrongRecipient.response.text(), /authorization recipient or value/);

  const shaved = await gate(validPayload({ authorization: { value: '9999' } }));
  assert.equal(shaved.paid, false);
});

test('a replayed authorization is refused before it reaches the facilitator', async () => {
  const kv = stubKv({ [`x402:nonce:eip155:84532:${NONCE}`]: 'spent' });
  const res = await gate(validPayload(), { kv });
  assert.equal(res.paid, false);
  assert.equal(res.response.status, 402);
  assert.match(await res.response.text(), /already been used/);
});

test('malformed payment payloads are 400, not 402', async () => {
  const notBase64 = await gate('!!!not base64!!!');
  assert.equal(notBase64.response.status, 400);

  const notAnObject = await gate([1, 2, 3]);
  assert.equal(notAnObject.response.status, 400);

  const wrongVersion = await gate({ ...validPayload(), x402Version: 1 });
  assert.equal(wrongVersion.response.status, 400);
  assert.equal((await wrongVersion.response.json()).code, 'unsupported_version');

  const noAuthorization = await gate({ ...validPayload(), payload: {} });
  assert.equal(noAuthorization.response.status, 400);

  const badNonce = await gate(validPayload({ authorization: { nonce: '0x1234' } }));
  assert.equal(badNonce.response.status, 400);
});


const CFG_V1 = {
  ...CFG,
  payments: {
    ...CFG.payments,
    x402: {
      ...CFG.payments.x402,
      profiles: {
        ...CFG.payments.x402.profiles,
        testnet: { ...CFG.payments.x402.profiles.testnet, network_v1: 'base-sepolia' },
      },
    },
  },
};

function validPayloadV1(overrides = {}) {
  const terms = paymentRequirementsV1(CFG_V1, '10000', RESOURCE);
  return {
    x402Version: 1,
    scheme: overrides.scheme ?? terms.scheme,
    network: overrides.network ?? terms.network,
    payload: {
      signature: `0x${'11'.repeat(65)}`,
      authorization: {
        from: '0x857b06519E91e3A54538791bDbb0E22373e36b66',
        to: terms.payTo,
        value: terms.maxAmountRequired,
        validAfter: '1740672089',
        validBefore: '1740672154',
        nonce: NONCE,
        ...(overrides.authorization ?? {}),
      },
    },
  };
}

const gateV1 = (payload, { kv = stubKv(), cfg = CFG_V1 } = {}) => {
  const headers = payload === undefined ? {} : { 'X-PAYMENT': typeof payload === 'string' ? payload : x402.b64encode(payload) };
  const request = new Request(`${BASE}/api/audit`, { method: 'POST', headers });
  return requirePayment(request, { PAYMENTS: kv }, cfg, { amountAtomic: '10000', resource: RESOURCE });
};

test('the v1 challenge uses v1 field names and a network name, not a CAIP-2 id', () => {
  const terms = paymentRequirementsV1(CFG_V1, '10000', RESOURCE);
  assert.equal(terms.network, 'base-sepolia');
  assert.equal(terms.maxAmountRequired, '10000');
  assert.equal(terms.resource, RESOURCE.url);
  assert.equal(terms.amount, undefined);
  assert.deepEqual(terms.extra, { name: 'USDC', version: '2' });

  assert.equal(paymentRequirementsV1(CFG, '10000', RESOURCE), null);
});

test('discovery metadata rides along in both versions, and only when declared', () => {
  const described = { ...RESOURCE, outputSchema: { input: { type: 'http', method: 'POST', discoverable: true } } };

  const v1 = paymentRequirementsV1(CFG_V1, '10000', described);
  assert.deepEqual(v1.outputSchema, described.outputSchema);
  assert.equal(v1.outputSchema.input.discoverable, true);

  const v2 = paymentRequirements(CFG_V1, '10000', described);
  assert.deepEqual(v2.extensions, { bazaar: { info: described.outputSchema } });

  assert.ok(!('outputSchema' in paymentRequirementsV1(CFG_V1, '10000', RESOURCE)));
  assert.ok(!('extensions' in paymentRequirements(CFG_V1, '10000', RESOURCE)));
});

test('the audit endpoint declares itself discoverable, with its real request shape', () => {
  const schema = worker.AUDIT_SCHEMA;

  assert.equal(schema.input.discoverable, true, 'without this the endpoint is never catalogued');
  assert.equal(schema.input.method, 'POST');
  assert.equal(schema.input.bodyType, 'json');
  assert.equal(schema.input.body.url.required, true);
  assert.deepEqual(Object.keys(schema.input.body), ['url']);
  assert.equal(parseAuditRequest({ url: 'https://example.com' }).error, undefined);
});

test('one 402 answers both versions: v1 in the body, v2 in the header', async () => {
  const res = await gateV1(undefined);
  assert.equal(res.response.status, 402);

  const body = await res.response.json();
  assert.equal(body.x402Version, 1);
  assert.equal(body.accepts.length, 1);
  assert.equal(body.accepts[0].network, 'base-sepolia');
  assert.equal(body.accepts[0].maxAmountRequired, '10000');

  const header = x402.b64decode(res.response.headers.get('PAYMENT-REQUIRED'));
  assert.equal(header.x402Version, 2);
  assert.equal(header.accepts[0].network, 'eip155:84532');
  assert.equal(header.accepts[0].amount, '10000');
});

test('a v1 payer cannot redirect or shave the payment', async () => {
  const wrongRecipient = await gateV1(validPayloadV1({ authorization: { to: '0xdead000000000000000000000000000000000001' } }));
  assert.equal(wrongRecipient.paid, false);
  assert.match(await wrongRecipient.response.text(), /authorization recipient or value/);

  const shaved = await gateV1(validPayloadV1({ authorization: { value: '9999' } }));
  assert.equal(shaved.paid, false);

  for (const overrides of [{ network: 'base' }, { scheme: 'upto' }]) {
    const res = await gateV1(validPayloadV1(overrides));
    assert.equal(res.paid, false, `expected rejection for ${JSON.stringify(overrides)}`);
    assert.equal(res.response.status, 402);
  }
});

test('replay protection spans both versions for the same chain', async () => {
  const key = `x402:nonce:eip155:84532:${NONCE}`;
  const v1 = await gateV1(validPayloadV1(), { kv: stubKv({ [key]: 'spent' }) });
  assert.match(await v1.response.text(), /already been used/);

  const v2 = await gate(validPayload(), { kv: stubKv({ [key]: 'spent' }) });
  assert.match(await v2.response.text(), /already been used/);
});

test('each version is answered in the header it listens on', () => {
  const settlement = { success: true, transaction: `0x${'cd'.repeat(32)}`, network: 'base-sepolia' };
  const v1 = attachSettlement(new Response('{}'), settlement, 1);
  assert.ok(v1.headers.get('X-PAYMENT-RESPONSE'));
  assert.equal(v1.headers.get('PAYMENT-RESPONSE'), null);

  const v2 = attachSettlement(new Response('{}'), settlement, 2);
  assert.ok(v2.headers.get('PAYMENT-RESPONSE'));
  assert.equal(v2.headers.get('X-PAYMENT-RESPONSE'), null);
});

test('a version-mismatched payload is refused rather than coerced', async () => {
  const v2InV1Header = await gateV1({ ...validPayloadV1(), x402Version: 2 });
  assert.equal(v2InV1Header.response.status, 400);
  assert.equal((await v2InV1Header.response.json()).code, 'unsupported_version');

  const v1InV2Header = await gate({ ...validPayload(), x402Version: 1 }, { cfg: CFG_V1 });
  assert.equal(v1InV2Header.response.status, 400);
  assert.equal((await v1InV2Header.response.json()).code, 'unsupported_version');
});

test('X-PAYMENT is ignored on a rail that does not offer v1', async () => {
  const res = await gateV1(validPayloadV1(), { cfg: CFG });
  assert.equal(res.paid, false);
  assert.equal(res.response.status, 402);
  const body = await res.response.json();
  assert.equal(body.x402Version, 2);
});


test('no source directory is published as a static asset by accident', async () => {
  const root = new URL('../', import.meta.url);
  const entries = (await readdir(root, { withFileTypes: true })).map((e) => e.name).sort();
  const ignored = new Set(
    (await readFile(new URL('../.assetsignore', import.meta.url), 'utf8'))
      .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
      .map((l) => l.replace(/^\//, '')),
  );

  const cfg = JSON.parse(await readFile(new URL('../site.config.json', import.meta.url), 'utf8'));

  const published = new Set([
    ...(cfg.indexnow_key ? [`${cfg.indexnow_key}.txt`] : []),
    '404.html', 'api', 'assets', 'dashboard.html', 'health.json', 'health-weeks.json', 'index.html',
    'l', 'listings', 'llms-full.txt', 'llms.txt', 'openapi.yaml', 'robots.txt',
    'scores.json', 'sitemap.xml', '.well-known',
    'feed.xml', 'feed.json', 'opensearch.xml',
    'report.html', 'x402.html', 'mcp-servers.html', 'leaderboard.html',
    'compare.html', 'checks', 'owner-report.html', 'search-pages.html', 'mcp-doctor.html', 'score-history.json',
    'apex.html',
    'router.html',
  ]);

  const unclassified = entries.filter((e) => !ignored.has(e) && !published.has(e));
  assert.deepEqual(unclassified, [],
    `add these to .assetsignore, or to the published list in this test: ${unclassified.join(', ')}`);
});

test('the stdio server offers exactly the Worker tools plus register_product', async () => {
  const { TOOLS, HOSTED_TOOLS } = await import('../mcp/server.mjs');
  assert.deepEqual(HOSTED_TOOLS.map((t) => t.name), mcpTools(BASE).map((t) => t.name));

  const extra = TOOLS.map((t) => t.name).filter((n) => !mcpTools(BASE).some((t) => t.name === n));
  assert.deepEqual(extra, ['register_product']);

  for (const t of TOOLS) {
    assert.equal(typeof t.description, 'string', `${t.name} has no description`);
    assert.equal(t.inputSchema?.type, 'object', `${t.name} has no object inputSchema`);
  }
});

test('no .assetsignore pattern silently excludes a nested published file', async () => {
  const root = new URL('../', import.meta.url);
  const unanchored = (await readFile(new URL('../.assetsignore', import.meta.url), 'utf8'))
    .split('\n').map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('/'));

  const names = new Set();
  const walk = async (rel) => {
    for (const e of await readdir(new URL(rel, root), { withFileTypes: true })) {
      names.add(e.name);
      if (e.isDirectory()) await walk(`${rel}${e.name}/`);
    }
  };
  for (const dir of ['api/', 'assets/', 'l/', 'listings/', '.well-known/']) await walk(dir);

  const collisions = unanchored.filter((p) => names.has(p));
  assert.deepEqual(collisions, [],
    `these .assetsignore patterns also match published files nested under api/, l/, `
    + `listings/, assets/ or .well-known/ — anchor them with a leading slash: ${collisions.join(', ')}`);
});


const wellKnown = (name) => readFile(new URL(`../.well-known/${name}`, import.meta.url), 'utf8');

test('every published skill matches the digest the index claims for it', async () => {
  const { createHash } = await import('node:crypto');
  const index = JSON.parse(await wellKnown('agent-skills/index.json'));

  assert.ok(index.skills.length > 0, 'the skills index is empty');
  assert.match(index.$schema, /schemas\.agentskills\.io/);

  for (const skill of index.skills) {
    assert.match(skill.name, /^[a-z0-9-]{1,64}$/, `${skill.name} is not a legal skill name`);
    assert.ok(['skill-md', 'archive'].includes(skill.type), `${skill.name} has type ${skill.type}`);
    assert.ok(skill.description.length <= 1024, `${skill.name} description exceeds 1024 chars`);

    const body = await readFile(new URL(`..${skill.url}`, import.meta.url), 'utf8');
    const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
    assert.equal(skill.digest, digest, `${skill.name}: index digest does not match the published file`);

    assert.doesNotMatch(body, /\{\{/, `${skill.name} shipped with an unfilled placeholder`);
  }
});

test('the A2A card is served at both the 1.0 path and the pre-0.3 one', async () => {
  const current = await wellKnown('agent-card.json');
  const legacy = await wellKnown('agent.json');

  assert.equal(current, legacy, 'the two agent card paths have drifted apart');
  assert.ok(JSON.parse(current).name, 'the agent card has no name');
});

test('the MCP server card is served at both paths the specs disagree on', async () => {
  const sep = await wellKnown('mcp.json');
  const cloudflare = await wellKnown('mcp/server-card.json');

  assert.equal(sep, cloudflare, 'the two MCP card paths have drifted apart');
  assert.ok(JSON.parse(sep), 'the MCP server card is not valid JSON');
});

test('agents.json advertises only interfaces this site actually serves', async () => {
  const raw = await wellKnown('agents.json');
  assert.doesNotMatch(raw, /\{\{/, 'an unfilled {{PLACEHOLDER}} survived the build');
  const manifest = JSON.parse(raw);

  assert.equal(manifest.interfaces.json_api, `${BASE}/api/index.json`);
  assert.equal(manifest.interfaces.webmcp, `${BASE}/`);
  assert.equal(manifest.interfaces.agent_card, `${BASE}/.well-known/agent-card.json`);
  assert.equal(manifest.interfaces.web_bot_auth, `${BASE}${DIRECTORY_PATH}`);
  assert.equal(manifest.identity.signature_directory, `${BASE}${DIRECTORY_PATH}`);
  assert.equal(manifest.web_bot_auth.signature_directory, `${BASE}${DIRECTORY_PATH}`);
  assert.match(manifest.identity.contact, /^mailto:/);

  const home = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  for (const tool of manifest.webmcp.tools) {
    assert.match(home, new RegExp(`name: '${tool.name}'`), `agents.json advertises a WebMCP tool the page does not register: ${tool.name}`);
  }
});

test('security.txt is a valid, unexpired RFC 9116 file', async () => {
  const raw = await wellKnown('security.txt');
  assert.match(raw, /^Contact: mailto:.+@.+$/m);
  assert.match(raw, new RegExp(`^Canonical: ${BASE}/\\.well-known/security\\.txt$`, 'm'));

  const expires = raw.match(/^Expires: (.+)$/m);
  assert.ok(expires, 'RFC 9116 requires exactly one Expires field');
  assert.ok(new Date(expires[1]).getTime() > Date.now(),
    'security.txt has expired — bump Expires in templates/security.txt and rebuild');
});


const LISTINGS = [
  { slug: 'my-product', name: 'My Product', tier: 'free' },
  { slug: 'paid-thing', name: 'Paid Thing', tier: 'featured' },
];
const SCORES = { 'my-product': { letter: 'B', score: 84 } };
const callBadge = (qs) => handleBadge(new URL(`${BASE}/badge.svg${qs}`), LISTINGS, SCORES);

test('the badge reflects the listing tier', async () => {
  const free = await callBadge('?slug=my-product').text();
  assert.match(free, /<text[^>]*>indexed<\/text>/);
  assert.match(free, /AI Agent Ready/);

  const featured = await callBadge('?slug=paid-thing').text();
  assert.match(featured, /featured/);
  assert.match(featured, new RegExp(badge.COLOURS.featured));

  assert.match(await callBadge('?slug=MY-PRODUCT').text(), /indexed/);
});

test('the score badge shows a stored grade, never an audit', async () => {
  const scored = await callBadge('?slug=my-product&show=score');
  const svg = await scored.text();
  assert.match(svg, /B · 84\/100/);
  assert.match(svg, new RegExp(badge.GRADE_COLOURS.B));
  assert.match(svg, /Agent Readability/, 'the score badge gets its own default label');

  const unscored = await callBadge('?slug=paid-thing&show=score');
  assert.match(await unscored.text(), /not scored yet/);
  assert.match(unscored.headers.get('cache-control'), /max-age=900/);

  assert.match(await callBadge('?slug=my-product').text(), /indexed/);
});

test('a badge request never answers with a broken image', async () => {
  for (const [qs, expected] of [
    ['', /pass \?slug=/],
    ['?slug=', /pass \?slug=/],
    ['?slug=does-not-exist', /not indexed/],
  ]) {
    const resp = await callBadge(qs);
    assert.equal(resp.status, 200, `${qs} must still be a 200 image`);
    assert.equal(resp.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
    assert.match(await resp.text(), expected);
  }

  const hit = await callBadge('?slug=my-product');
  assert.match(hit.headers.get('cache-control'), /max-age=3600/);
});

test('badge text is escaped and cannot inject markup', async () => {
  const evil = '"><script>alert(1)</script>';
  const svg = badgeSvg(evil, 'x', '#000');
  assert.ok(!svg.includes('<script>'), 'raw markup must not survive');
  assert.match(svg, /&lt;script&gt;/);

  const viaQuery = await handleBadge(new URL(`${BASE}/badge.svg?slug=my-product&label=${encodeURIComponent(evil)}`), LISTINGS).text();
  assert.ok(!viaQuery.includes('<script>'));
});

test('badge geometry leaves room for its text', () => {
  for (const text of ['A', 'indexed', 'AI Agent Ready', 'WWWWWWWWWW', 'iiiiiiiiii']) {
    const svg = badgeSvg('AI Agent Ready', text, '#000');
    const width = Number(svg.match(/width="(\d+)"/)[1]);
    assert.ok(width >= badge.textWidth('AI Agent Ready') + badge.textWidth(text) + 36,
      `${text} needs more room`);
  }
});


async function signingEnv() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const priv = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const fromB64url = (v) => Buffer.from(v.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
  const blob = Buffer.concat([fromB64url(priv.d), fromB64url(pub.x)]);
  assert.equal(blob.length, 64, 'seed||publicKey');
  return { env: { SIGNING_KEY: blob.toString('base64') }, verifyKey: pair.publicKey, x: pub.x };
}

const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

test('a signed response verifies against the published key', async () => {
  const { env, verifyKey, x } = await signingEnv();
  const request = new Request(`${BASE}/api/index.json`);
  const signed = await signResponse(request, new Response('{"count":2}', { status: 200 }), env, 1_800_000_000_000);

  const digest = signed.headers.get('content-digest');
  const input = signed.headers.get('signature-input');
  const sig = signed.headers.get('signature');
  assert.ok(digest && input && sig, 'all three headers must be present');
  assert.match(digest, /^sha-256=:[A-Za-z0-9+/]+=*:$/);

  const body = await signed.clone().arrayBuffer();
  assert.equal(digest, await contentDigest(new Uint8Array(body)));

  const params = input.replace(/^sig1=/, '');
  const base = signatureBase([
    ['"@status"', '200'],
    ['"content-digest"', digest],
    ['"@authority";req', new URL(BASE).host],
    ['"@path";req', '/api/index.json'],
  ], params);

  const raw = sig.replace(/^sig1=:/, '').replace(/:$/, '');
  assert.match(raw, B64_RE);
  const ok = await crypto.subtle.verify(
    'Ed25519', verifyKey, Buffer.from(raw, 'base64'), new TextEncoder().encode(base),
  );
  assert.ok(ok, 'the signature must verify over the reconstructed base');

  const directory = await keyDirectory(env);
  assert.equal(directory.keys[0].x, x);
  assert.match(input, new RegExp(`keyid="${directory.keys[0].kid.replace(/[+/]/g, '\\$&')}"`));
  assert.match(input, /alg="ed25519"/);
  assert.match(input, /created=1800000000/);
});

test('a signature cannot be lifted onto another resource', async () => {
  const { env, verifyKey } = await signingEnv();
  const signed = await signResponse(new Request(`${BASE}/api/index.json`), new Response('{}'), env);
  const digest = signed.headers.get('content-digest');
  const params = signed.headers.get('signature-input').replace(/^sig1=/, '');
  const raw = signed.headers.get('signature').replace(/^sig1=:/, '').replace(/:$/, '');

  const wrongPath = signatureBase([
    ['"@status"', '200'],
    ['"content-digest"', digest],
    ['"@authority";req', 'index.kc-it.pl'],
    ['"@path";req', '/api/revenue.json'],
  ], params);
  assert.equal(
    await crypto.subtle.verify('Ed25519', verifyKey, Buffer.from(raw, 'base64'), new TextEncoder().encode(wrongPath)),
    false,
  );
});

test('without a key, nothing is signed and the directory is absent', async () => {
  const plain = await signResponse(new Request(`${BASE}/`), new Response('hi'), {});
  assert.equal(plain.headers.get('signature'), null);
  assert.equal(plain.headers.get('content-digest'), null);
  assert.equal(await keyDirectory({}), null);
  assert.equal(await signingKey({}), null);

  assert.equal(await signingKey({ SIGNING_KEY: 'dG9vLXNob3J0' }), null);
  assert.equal((await signResponse(new Request(`${BASE}/`), new Response('hi'), { SIGNING_KEY: 'dG9vLXNob3J0' })).headers.get('signature'), null);
  assert.deepEqual(await botAuthHeaders({}, 'GET', 'https://example.com/'), {});
});

test('outbound audit requests are signed under the web-bot-auth profile', async () => {
  const { env, verifyKey } = await signingEnv();
  const headers = await botAuthHeaders(env, 'get', 'https://customer.example/llms.txt', 1_800_000_000_000);
  const params = headers['signature-input'].replace(/^sig1=/, '');

  assert.match(params, /tag="web-bot-auth"/);
  assert.match(params, /expires=1800000300/, 'a request signature must expire');
  assert.match(params, /^\("@method" "@authority" "@path"\)/);

  const base = signatureBase([
    ['"@method"', 'GET'],
    ['"@authority"', 'customer.example'],
    ['"@path"', '/llms.txt'],
  ], params);
  const raw = headers.signature.replace(/^sig1=:/, '').replace(/:$/, '');
  assert.ok(await crypto.subtle.verify('Ed25519', verifyKey, Buffer.from(raw, 'base64'), new TextEncoder().encode(base)));
});

test('the key directory is shaped the way verifiers expect', async () => {
  const { env, x } = await signingEnv();
  const dir = await keyDirectory(env);
  assert.deepEqual(Object.keys(dir).sort(), ['keys', 'purpose']);
  const key = dir.keys[0];
  assert.equal(key.kty, 'OKP');
  assert.equal(key.crv, 'Ed25519');
  assert.equal(key.x, x);
  assert.ok(key.kid.length > 20, 'kid is the RFC 7638 thumbprint');
  assert.ok(!('d' in key), 'the private half must never be published');
  assert.equal(DIRECTORY_PATH, '/.well-known/http-message-signatures-directory');

  assert.equal(key.kid, await sign.thumbprint(x));
});


const FULL_RESULT = {
  ok: true,
  url: 'https://example.com/',
  audited_at: '2026-07-25T00:00:00.000Z',
  score: 62,
  max_score: 100,
  letter: 'D',
  grade: 'partially readable',
  passed: 8,
  total_checks: 13,
  checks: [
    { id: 'llms_txt', label: 'llms.txt published', weight: 15, pass: false, detail: 'HTTP 404', fix: 'Publish /llms.txt …', snippet: '# /llms.txt …' },
    { id: 'https', label: 'served over HTTPS', weight: 5, pass: true, detail: 'served over https' },
  ],
  next_steps: [{ check: 'llms_txt', label: 'llms.txt published', weight: 15, fix: 'Publish …', snippet: '# …' }],
};

test('the free view withholds exactly what the paid audit sells', () => {
  const view = freeView(FULL_RESULT, { what: 'more' });

  assert.equal(view.letter, 'D');
  assert.equal(view.score, 62);
  assert.equal(view.tier, 'free');
  assert.equal(view.checks.length, 2);
  assert.equal(view.checks[0].label, 'llms.txt published');
  assert.equal(view.checks[0].pass, false);

  const serialised = JSON.stringify(view);
  for (const leaked of ['"detail":', '"fix":', '"snippet":', '"next_steps":', 'HTTP 404']) {
    assert.ok(!serialised.includes(leaked), `free tier leaked "${leaked}"`);
  }
});

test('the free view whitelists fields, so a new paid field cannot leak by omission', () => {
  const withNewSecret = {
    ...FULL_RESULT,
    competitor_analysis: 'a future paid field',
    checks: [{ ...FULL_RESULT.checks[0], remediation_cost: '$$$' }],
  };
  const serialised = JSON.stringify(freeView(withNewSecret, {}));
  assert.ok(!serialised.includes('competitor_analysis'));
  assert.ok(!serialised.includes('remediation_cost'));
});

test('letterGrade bands cover A to F with no gaps', () => {
  assert.equal(letterGrade(100), 'A');
  assert.equal(letterGrade(90), 'A');
  assert.equal(letterGrade(89), 'B');
  assert.equal(letterGrade(80), 'B');
  assert.equal(letterGrade(70), 'C');
  assert.equal(letterGrade(60), 'D');
  assert.equal(letterGrade(45), 'E');
  assert.equal(letterGrade(44), 'F');
  assert.equal(letterGrade(0), 'F');
  for (let n = 0; n <= 100; n += 1) assert.match(letterGrade(n), /^[A-F]$/);
});

test('every check has a label, and every fixable one a snippet for the right origin', () => {
  const ids = Object.keys(CHECK_LABELS);
  assert.equal(ids.length, 13, 'a label per check');
  for (const id of ids) assert.ok(CHECK_LABELS[id].length > 3, `${id} needs a readable label`);

  const snippet = snippetFor('llms_txt', 'https://customer.example/');
  assert.match(snippet, /customer\.example/);
  assert.ok(!snippet.includes('{{ORIGIN}}'), 'placeholder must be substituted');
  assert.ok(!snippet.includes('customer.example//'), 'trailing slash must not double up');

  assert.equal(snippetFor('https', 'https://x.example'), null);
  assert.equal(snippetFor('nonexistent_check', 'https://x.example'), null);
});

test('auditing our own hostname goes through ASSETS, not the network', () => {
  const assets = { fetch() { return new Response('x'); } };
  const req = new Request('https://index.kc-it.pl/api/score?url=x');

  assert.ok(score.fetcherFor(req, { ASSETS: assets }, 'https://index.kc-it.pl/'),
    'same host must be served from the binding');
  assert.equal(score.fetcherFor(req, { ASSETS: assets }, 'https://example.com/'), undefined,
    'a third-party host must use the real network');

  const wd = new Request('https://ai-product-index.110kc3.workers.dev/api/score?url=x');
  assert.ok(score.fetcherFor(wd, { ASSETS: assets }, 'https://ai-product-index.110kc3.workers.dev/x'));
  assert.equal(score.fetcherFor(wd, { ASSETS: assets }, 'https://index.kc-it.pl/'), undefined);

  assert.equal(score.fetcherFor(req, {}, 'https://index.kc-it.pl/'), undefined);
});

test('a self-audit can see the routes the Worker generates, not just its files', async () => {
  const { DIRECTORY_PATH } = await import('../worker/signing.js');
  const keyed = await signingEnv();
  const assets = { fetch() { return new Response('not found', { status: 404 }); } };
  const env = { ...keyed.env, ASSETS: assets };
  const req = new Request('https://index.percall.dev/api/score?url=x');
  const fetcher = score.fetcherFor(req, env, 'https://index.percall.dev/');

  const directory = await fetcher(`https://index.percall.dev${DIRECTORY_PATH}`);
  assert.equal(directory.status, 200, 'the key directory 404d in a self-audit');
  assert.ok((await directory.json()).keys?.length, 'the directory served no keys');

  assert.equal((await fetcher('https://index.percall.dev/llms.txt')).status, 404);

  const unkeyed = score.fetcherFor(req, { ASSETS: assets }, 'https://index.percall.dev/');
  assert.equal((await unkeyed(`https://index.percall.dev${DIRECTORY_PATH}`)).status, 404);
});

test('a response built in-Worker still reports where it came from', async () => {
  const { __testing: a } = await import('../worker/audit.js');
  const target = 'https://index.percall.dev/';

  const built = new Response('# hi\n', { status: 200, headers: { 'content-type': 'text/markdown' } });
  assert.equal(built.url, '', 'precondition: a Response built in-Worker has no url');

  const r = await a.get(target, { fetchImpl: async () => built });
  assert.equal(r.url, target, 'an empty Response.url must fall back to the URL we asked for');
  assert.doesNotThrow(() => new URL(r.url), 'the reported url must be parseable');

  const redirected = new Response('x', { status: 200 });
  Object.defineProperty(redirected, 'url', { value: 'https://index.percall.dev/landed' });
  const r2 = await a.get(target, { fetchImpl: async () => redirected });
  assert.equal(r2.url, 'https://index.percall.dev/landed');
});

test('a self-audit sees content negotiation, not the committed bytes', async () => {
  const served = {};
  const assets = {
    fetch(req) {
      const p = new URL(req.url).pathname;
      served.last = p;
      const isMd = p.endsWith('.txt');
      return new Response(isMd ? '# llms\n' : '<html></html>', {
        status: 200,
        headers: { 'content-type': isMd ? 'text/plain' : 'text/html' },
      });
    },
  };
  const req = new Request('https://index.percall.dev/api/score?url=x');
  const fetcher = score.fetcherFor(req, { ASSETS: assets }, 'https://index.percall.dev/');

  const md = await fetcher('https://index.percall.dev/', { headers: { accept: 'text/markdown' } });
  assert.equal(served.last, '/llms-full.txt', 'Accept: text/markdown did not swap the body');
  assert.match(md.headers.get('content-type') ?? '', /markdown/,
    'the negotiated body went out labelled as the asset store typed it');

  const html = await fetcher('https://index.percall.dev/');
  assert.equal(served.last, '/');
  assert.match(html.headers.get('content-type') ?? '', /html/);

  assert.ok(html.headers.get('link'), 'no Link header — the header layer did not run');
  assert.ok(html.headers.get('x-agent-welcome'));
});

test('the free score refuses the same targets the paid one does', async () => {
  const cfg = { base: BASE, payments: CFG.payments };
  const call = (qs) => handleScore(new Request(`${BASE}/api/score${qs}`), {}, cfg, resolveX402(cfg));

  assert.equal((await call('')).status, 400);
  assert.equal((await call('?url=http://127.0.0.1/')).status, 400);
  assert.equal((await call('?url=http://169.254.169.254/')).status, 400);
  assert.equal((await call('?url=file:///etc/passwd')).status, 400);
  assert.equal((await call('?url=not-a-url')).status, 400);

  const body = await (await call('')).json();
  assert.equal(body.code, 'missing_url');
  assert.match(body.example, /\/api\/score\?url=/);
});

test('the upsell names a real price from the active rail', () => {
  const up = score.upsellFor(BASE, resolveX402(CFG));
  assert.equal(up.price, '0.01 USDC');
  assert.match(up.endpoint, /\/api\/audit$/);
  assert.match(up.terms, /\/api\/x402\/info$/);

  assert.equal(score.upsellFor(BASE, null).price, null);
});

test('the free score is rate limited per IP, and cache hits are not', async () => {
  const store = new Map();
  const kv = {
    async get(k) { return store.get(k) ?? null; },
    async put(k, v) { store.set(k, v); },
    async delete(k) { store.delete(k); },
  };
  const cfg = { base: BASE, payments: CFG.payments };
  const hour = new Date().toISOString().slice(0, 13);
  store.set(`${score.RATE_PREFIX}9.9.9.9:${hour}`, String(score.RATE_LIMIT_PER_HOUR));
  store.set(`${score.CACHE_PREFIX}v2:https://cached.example/`, JSON.stringify({ ok: true, letter: 'B', tier: 'free' }));

  const call = (target, checks) => handleScore(
    new Request(`${BASE}/api/score?url=${encodeURIComponent(target)}${checks ? `&checks=${checks}` : ''}`, { headers: { 'cf-connecting-ip': '9.9.9.9' } }),
    { PAYMENTS: kv }, cfg, resolveX402(cfg),
  );

  const limited = await call('https://fresh.example/');
  assert.equal(limited.status, 429);
  const limitedBody = await limited.json();
  assert.equal(limitedBody.code, 'rate_limited');
  assert.ok(limitedBody.unlock, 'a refusal should still point at the paid endpoint');

  const cached = await call('https://cached.example/');
  assert.equal(cached.status, 200);
  const cachedBody = await cached.json();
  assert.equal(cachedBody.cached, true);
  assert.equal(cachedBody.letter, 'B');

  const otherSet = await call('https://cached.example/', 'v1');
  assert.equal(otherSet.status, 429, 'a v1 request was served the cached v2 grade');
});


const pageFetch = async () => new Response('<!DOCTYPE html><title>Audited</title>', {
  status: 200, headers: { 'content-type': 'text/html' },
});

async function scoreFrom(ip, target, kv) {
  const cfg = { base: BASE, payments: CFG.payments };
  return handleScore(
    new Request(`${BASE}/api/score?url=${encodeURIComponent(target)}`, { headers: { 'cf-connecting-ip': ip } }),
    { PAYMENTS: kv }, cfg, resolveX402(cfg),
  );
}

async function withPageFetch(run) {
  const realFetch = globalThis.fetch;
  const realRewriter = globalThis.HTMLRewriter;
  globalThis.fetch = pageFetch;
  globalThis.HTMLRewriter = class {
    on() { return this; }
    transform(response) { return response; }
  };
  try {
    return await run();
  } finally {
    globalThis.fetch = realFetch;
    globalThis.HTMLRewriter = realRewriter;
  }
}

const rejectedWrite = () => { throw new Error('KV PUT failed: 429 Too Many Requests'); };

test('parallel scores from one IP all get a grade when KV rejects fast counter writes', async () => {
  const store = new Map();
  const written = new Set();
  const kv = {
    async get(key) { return store.get(key) ?? null; },
    async put(key, value) {
      if (written.has(key)) rejectedWrite();
      written.add(key);
      store.set(key, value);
    },
  };
  const responses = await withPageFetch(() => Promise.all(
    ['a', 'b', 'c'].map((name) => scoreFrom('192.0.2.1', `https://${name}.example/`, kv)),
  ));
  assert.deepEqual(responses.map((r) => r.status), [200, 200, 200]);
});

test('a failed cache write still returns the finished grade', async () => {
  const kv = {
    async get() { return null; },
    async put(key) { if (key.startsWith(score.CACHE_PREFIX)) rejectedWrite(); },
  };
  const response = await withPageFetch(() => scoreFrom('192.0.2.2', 'https://uncached.example/', kv));
  assert.equal(response.status, 200);
  assert.ok((await response.json()).letter);
});

test('the hourly limit holds when every counter write fails', async () => {
  const kv = { async get() { return null; }, async put() { rejectedWrite(); } };
  const requests = Array.from({ length: score.RATE_LIMIT_PER_HOUR + 5 }, (_, i) => `https://burst-${i}.example/`);
  const responses = await withPageFetch(() => Promise.all(requests.map((target) => scoreFrom('192.0.2.3', target, kv))));
  assert.equal(responses.filter((r) => r.status === 200).length, score.RATE_LIMIT_PER_HOUR);
  assert.equal(responses.filter((r) => r.status === 429).length, 5);

  const otherClient = await withPageFetch(() => scoreFrom('192.0.2.4', 'https://other.example/', kv));
  assert.equal(otherClient.status, 200);
});

test('a counter write carries the increments that KV rejected earlier', async () => {
  const writes = [];
  const kv = {
    async get() { return null; },
    async put(key, value) {
      if (!key.startsWith(score.RATE_PREFIX)) return;
      writes.push(value);
      if (writes.length < 3) rejectedWrite();
    },
  };
  await withPageFetch(async () => {
    for (const name of ['a', 'b', 'c']) await scoreFrom('192.0.2.5', `https://${name}.example/`, kv);
  });
  assert.equal(writes.at(-1), '3');
});


test('an ASSETS .html redirect is absorbed, not passed through', async () => {
  const seen = [];
  const env = {
    ASSETS: {
      async fetch(req) {
        const path = new URL(req.url).pathname;
        seen.push(path);
        if (path.endsWith('.html')) {
          return new Response(null, { status: 307, headers: { location: path.replace(/\.html$/, '') } });
        }
        return new Response(`content of ${path}`, { status: 200 });
      },
    },
  };

  const req = new Request(`${BASE}/l/my-product.html`);
  const resp = await worker.fetchAsset(env, new URL(`${BASE}/l/my-product.html`), req.headers);
  assert.equal(resp.status, 200, 'the caller must get content, not a redirect');
  assert.equal(await resp.text(), 'content of /l/my-product');
  assert.deepEqual(seen, ['/l/my-product.html', '/l/my-product']);
});

test('absorbing a redirect follows exactly one hop', async () => {
  let calls = 0;
  const env = {
    ASSETS: {
      async fetch() {
        calls += 1;
        return new Response(null, { status: 307, headers: { location: '/loop' } });
      },
    },
  };
  const resp = await worker.fetchAsset(env, new URL(`${BASE}/loop`), new Headers());
  assert.equal(calls, 2, 'one hop only');
  assert.equal(resp.status, 307, 'and the caller sees the unresolved redirect rather than hanging');
});

test('a non-redirect asset response is returned untouched', async () => {
  const env = { ASSETS: { async fetch() { return new Response('ok', { status: 200 }); } } };
  const resp = await worker.fetchAsset(env, new URL(`${BASE}/`), new Headers());
  assert.equal(resp.status, 200);
  assert.equal(await resp.text(), 'ok');

  const noLoc = { ASSETS: { async fetch() { return new Response(null, { status: 307 }); } } };
  assert.equal((await worker.fetchAsset(noLoc, new URL(`${BASE}/x`), new Headers())).status, 307);
});


test('a fully passing audit scores exactly 100, whatever the weights are', () => {
  const weights = [15, 5, 5, 5, 10, 8, 15, 7, 7, 5, 8, 10, 5];
  assert.equal(weights.reduce((a, b) => a + b), 105, 'fixture mirrors the shipped weights');

  const all = (pass) => weights.map((weight, i) => ({ id: `c${i}`, weight, pass }));
  assert.equal(audit.scoreChecks(all(true)).score, 100);
  assert.equal(audit.scoreChecks(all(true)).grade, 'high checklist coverage');
  assert.equal(audit.scoreChecks(all(false)).score, 0);
  assert.equal(audit.scoreChecks(all(false)).grade, 'very low checklist coverage');

  const half = weights.map((weight, i) => ({ id: `c${i}`, weight, pass: i % 2 === 0 }));
  const { score } = audit.scoreChecks(half);
  assert.ok(score > 0 && score < 100, `expected a partial score, got ${score}`);

  assert.equal(audit.scoreChecks([]).score, 0);
});

test('a raw signal is weightless, so promotion is always explicit', async () => {
  const { contentSignalsIn, __testing: a } = await import('../worker/audit.js');
  const weights = [15, 5, 5, 5, 10, 8, 15, 7, 7, 5, 8, 10, 5];
  const checks = weights.map((weight, i) => ({ id: `c${i}`, weight, pass: true }));
  const before = a.scoreChecks(checks).score;

  const signals = [
    a.signal('content_signals', 'x', false, 'absent', 'add it'),
    a.signal('api_catalog', 'y', true, 'present'),
  ];
  assert.ok(signals.every((s) => s.weight === undefined), 'a signal grew a weight');
  assert.equal(a.scoreChecks([...checks, ...signals]).score, before);

  assert.equal(signals[1].fix, undefined);
  assert.equal(signals[0].fix, 'add it');
  void contentSignalsIn;
});

test('no v2 weight may outrank a 2025 check', async () => {
  const { __testing: a } = await import('../worker/audit.js');
  const LOWEST_V1_WEIGHT = 5;
  for (const [id, weight] of Object.entries(a.V2_WEIGHTS)) {
    assert.ok(weight > 0, `${id} would be promoted to a scored check worth nothing`);
    assert.ok(weight < LOWEST_V1_WEIGHT, `${id} at ${weight} outranks the cheapest 2025 check`);
  }
});

test('v2 costs a 2025-perfect site exactly the weight it did not earn', async () => {
  const { __testing: a } = await import('../worker/audit.js');
  const v1Weights = [15, 5, 5, 5, 10, 8, 15, 7, 7, 5, 8, 10, 5];
  const v1Total = v1Weights.reduce((x, y) => x + y);
  const v2Extra = Object.values(a.V2_WEIGHTS).reduce((x, y) => x + y);

  assert.equal(v1Total, 105);
  assert.equal(v2Extra, 17);

  const perfect2025 = [
    ...v1Weights.map((weight, i) => ({ id: `c${i}`, weight, pass: true })),
    ...Object.entries(a.V2_WEIGHTS).map(([id, weight]) => ({ id, weight, pass: false })),
  ];
  const { score } = a.scoreChecks(perfect2025);
  assert.equal(score, 86);

  const perfect2026 = perfect2025.map((c) => ({ ...c, pass: true }));
  assert.equal(a.scoreChecks(perfect2026).score, 100);
});

test('an unknown or missing check set resolves to the default, never throws', async () => {
  const { resolveCheckSet, DEFAULT_CHECK_SET, CHECK_SETS } = await import('../worker/audit.js');
  assert.equal(resolveCheckSet('v1'), 'v1');
  assert.equal(resolveCheckSet('v2'), 'v2');
  assert.equal(resolveCheckSet(undefined), DEFAULT_CHECK_SET);
  assert.equal(resolveCheckSet('v3'), DEFAULT_CHECK_SET);
  assert.equal(resolveCheckSet(null), DEFAULT_CHECK_SET);
  assert.equal(resolveCheckSet({}), DEFAULT_CHECK_SET);
  assert.ok(CHECK_SETS.includes(DEFAULT_CHECK_SET));
});

test('the paid endpoint accepts an optional check set without loosening its URL boundary', async () => {
  const { parseAuditRequest, DEFAULT_CHECK_SET } = await import('../worker/audit.js');
  assert.equal(parseAuditRequest({ url: 'https://example.com' }).checkSet, DEFAULT_CHECK_SET);
  assert.equal(parseAuditRequest({ url: 'https://example.com', checks: 'v1' }).checkSet, 'v1');
  assert.equal(parseAuditRequest({ url: 'https://example.com', checks: 'nope' }).checkSet, DEFAULT_CHECK_SET);
  assert.ok(parseAuditRequest({ url: 'http://127.0.0.1/', checks: 'v1' }).error);
});

test('Content-Signal is read out of robots.txt, not merely detected', async () => {
  const { contentSignalsIn } = await import('../worker/audit.js');

  assert.equal(contentSignalsIn('User-agent: *\nContent-Signal: search=yes, ai-train=no\nAllow: /'),
    'search=yes, ai-train=no');
  assert.equal(contentSignalsIn('  content-signal:search=yes'), 'search=yes');

  assert.equal(contentSignalsIn('User-agent: *\nAllow: /'), null);
  assert.equal(contentSignalsIn(null), null);
  assert.equal(contentSignalsIn('# see https://contentsignals.org/ for content-signal docs'), null);
});


const decodeJwtPart = (part) =>
  JSON.parse(Buffer.from(part.replaceAll('-', '+').replaceAll('_', '/'), 'base64').toString('utf8'));

async function ed25519Secret() {
  const { subtle } = globalThis.crypto;
  const pair = await subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const jwk = await subtle.exportKey('jwk', pair.privateKey);
  const b64urlToBytes = (s) => Buffer.from(s.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
  return Buffer.concat([b64urlToBytes(jwk.d), b64urlToBytes(jwk.x)]).toString('base64');
}

test('CDP JWT carries the documented header and claims (EdDSA)', async () => {
  const apiKeySecret = await ed25519Secret();
  const header = await createCdpAuthHeader({
    apiKeyId: 'key-abc',
    apiKeySecret,
    method: 'POST',
    host: 'api.cdp.coinbase.com',
    path: '/platform/v2/x402/verify',
    now: 1_800_000_000,
  });

  assert.match(header, /^Bearer /);
  const [h, c, sig] = header.slice('Bearer '.length).split('.');
  assert.ok(sig.length > 0);

  const decodedHeader = decodeJwtPart(h);
  assert.equal(decodedHeader.alg, 'EdDSA');
  assert.equal(decodedHeader.kid, 'key-abc');
  assert.equal(decodedHeader.typ, 'JWT');
  assert.ok(decodedHeader.nonce);

  const claims = decodeJwtPart(c);
  assert.equal(claims.sub, 'key-abc');
  assert.equal(claims.iss, 'cdp');
  assert.equal(claims.nbf, 1_800_000_000);
  assert.ok(claims.exp > claims.nbf);
  assert.ok(claims.jti);
  assert.deepEqual(claims.uris, ['POST api.cdp.coinbase.com/platform/v2/x402/verify']);
});

test('CDP JWT signs with ES256 when given a PKCS8 PEM', async () => {
  const { subtle } = globalThis.crypto;
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const der = Buffer.from(await subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
  const pem = `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;

  const header = await createCdpAuthHeader({
    apiKeyId: 'ec-key', apiKeySecret: pem, method: 'POST', host: 'api.cdp.coinbase.com', path: '/platform/v2/x402/settle',
  });
  const decoded = decodeJwtPart(header.slice('Bearer '.length).split('.')[0]);
  assert.equal(decoded.alg, 'ES256');
  assert.equal(decoded.kid, 'ec-key');
});

test('each JWT is unique even for identical requests', async () => {
  const apiKeySecret = await ed25519Secret();
  const args = { apiKeyId: 'k', apiKeySecret, method: 'POST', host: 'h', path: '/p', now: 1_800_000_000 };
  const [a, b] = await Promise.all([createCdpAuthHeader(args), createCdpAuthHeader(args)]);
  assert.notEqual(a, b, 'nonce and jti must be freshly random per token');
});

test('an unrecognised key secret is rejected rather than signed with garbage', async () => {
  await assert.rejects(
    () => createCdpAuthHeader({ apiKeyId: 'k', apiKeySecret: 'dG9vLXNob3J0', method: 'POST', host: 'h', path: '/p' }),
    /unrecognised CDP API key secret/,
  );
});

test('facilitatorHeaders sends nothing for an unauthenticated rail', async () => {
  const res = await facilitatorHeaders(resolveX402(CFG), {}, 'POST', 'https://x402.org/facilitator/verify');
  assert.deepEqual(res, { ok: true, headers: {} });
});

test('a CDP rail without credentials fails closed instead of firing unauthenticated', async () => {
  const res = await facilitatorHeaders(resolveX402(withRail('cdp')), {}, 'POST', 'https://api.cdp.coinbase.com/platform/v2/x402/verify');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'payments_not_enabled');
});

test('a CDP rail with credentials produces an Authorization header', async () => {
  const env = { CDP_API_KEY_ID: 'key-abc', CDP_API_KEY_SECRET: await ed25519Secret() };
  const res = await facilitatorHeaders(resolveX402(withRail('cdp')), env, 'POST', 'https://api.cdp.coinbase.com/platform/v2/x402/settle');
  assert.equal(res.ok, true);
  assert.match(res.headers.Authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  const claims = decodeJwtPart(res.headers.Authorization.slice('Bearer '.length).split('.')[1]);
  assert.deepEqual(claims.uris, ['POST api.cdp.coinbase.com/platform/v2/x402/settle']);
});


test('parseAuditRequest rejects everything that is not a public http(s) URL', () => {
  for (const bad of [
    'http://127.0.0.1/', 'http://10.0.0.5/', 'http://192.168.1.1/', 'http://169.254.169.254/',
    'http://localhost/', 'http://box.local/', 'http://svc.internal/',
    'file:///etc/passwd', 'ftp://example.com/', 'javascript:alert(1)',
    'not-a-url', '', 'https://nodothost/',
  ]) {
    const res = parseAuditRequest({ url: bad });
    assert.ok(res.error, `expected rejection for ${JSON.stringify(bad)}`);
    assert.equal(res.url, undefined);
  }
});

test('parseAuditRequest accepts a normal public URL', () => {
  assert.deepEqual(parseAuditRequest({ url: 'https://example.com/docs' }), { url: 'https://example.com/docs', checkSet: 'v2' });
});

test('parseAuditRequest rejects non-object bodies', () => {
  for (const bad of [null, [], 'https://example.com', 42]) {
    assert.ok(parseAuditRequest(bad).error);
  }
});


const robotsBlocksAgent = (robots, agent, path) => audit.robotsBlockedAgents(robots, [agent], path).length > 0;

test('robotsBlocksAgent respects group scoping', () => {
  const robots = `
User-agent: *
Disallow: /

User-agent: GPTBot
Allow: /
`;
  assert.equal(robotsBlocksAgent(robots, 'GPTBot'), false);
  assert.equal(robotsBlocksAgent(robots, 'ClaudeBot'), true);
});

test('robotsBlocksAgent detects a targeted block', () => {
  const robots = `
User-agent: *
Allow: /

User-agent: CCBot
Disallow: /
`;
  assert.equal(robotsBlocksAgent(robots, 'CCBot'), true);
  assert.equal(robotsBlocksAgent(robots, 'GPTBot'), false);
});

test('robotsBlocksAgent ignores comments and a permissive default', () => {
  assert.equal(robotsBlocksAgent('# nothing here\nUser-agent: *\nAllow: /\n', 'GPTBot'), false);
  assert.equal(robotsBlocksAgent('', 'GPTBot'), false);
});

test('a group that names the agent replaces the wildcard group in either order', () => {
  const wildcardBlock = 'User-agent: *\nDisallow: /\n';
  for (const named of [
    'User-agent: GPTBot\nAllow: /\n',
    'User-agent: GPTBot\nDisallow:\n',
    'User-agent: GPTBot\nDisallow: /private\n',
    'User-agent: gptbot/1.2\nAllow: /\n',
  ]) {
    for (const robots of [`${named}\n${wildcardBlock}`, `${wildcardBlock}\n${named}`]) {
      assert.equal(robotsBlocksAgent(robots, 'GPTBot'), false, robots);
      assert.equal(robotsBlocksAgent(robots, 'ClaudeBot'), true, robots);
    }
  }
  const namedBlock = 'User-agent: GPTBot\nDisallow: /\n';
  const wildcardAllow = 'User-agent: *\nAllow: /\n';
  assert.equal(robotsBlocksAgent(namedBlock + wildcardAllow, 'GPTBot'), true);
  assert.equal(robotsBlocksAgent(wildcardAllow + namedBlock, 'GPTBot'), true);
});

test('all robots groups that name the agent are combined', () => {
  const robots = 'User-agent: GPTBot\nDisallow: /private\n\nUser-agent: *\nAllow: /\n\nUser-agent: CCBot\nUser-agent: GPTBot\nDisallow: /\n';
  assert.equal(robotsBlocksAgent(robots, 'GPTBot'), true);
  assert.equal(robotsBlocksAgent(robots, 'CCBot'), true);
  assert.equal(robotsBlocksAgent(robots, 'ClaudeBot'), false);
});

test('only allow and disallow lines end a list of robots user agents', () => {
  const robots = 'User-agent: GPTBot\nCrawl-delay: 1\nSitemap: https://a.example/s.xml\n\nUser-agent: CCBot\nDisallow: /\n';
  assert.equal(robotsBlocksAgent(robots, 'GPTBot'), true);
  assert.equal(robotsBlocksAgent(robots, 'CCBot'), true);
});

test('the longest matching robots rule wins and allow wins a tie', () => {
  const group = (...rules) => `User-agent: *\n${rules.join('\n')}\n`;
  const cases = [
    [['Allow: /', 'Disallow: /'], '/', false],
    [['Disallow: /', 'Allow: /'], '/', false],
    [['Disallow: /', 'Allow: /docs'], '/docs/a', false],
    [['Disallow: /', 'Allow: /docs'], '/', true],
    [['Allow: /', 'Disallow: /docs'], '/docs/a', true],
    [['Disallow: /*'], '/', true],
    [['Disallow: /', 'Allow: /$'], '/', false],
    [['Disallow: /', 'Allow: /$'], '/docs', true],
    [['Disallow: /*.pdf$'], '/a.pdf', true],
    [['Disallow: /*.pdf$'], '/a.pdf?x=1', false],
    [['Disallow: /a*b$'], '/ab-ab', true],
    [['Disallow: /ab*b$'], '/ab', false],
    [['Disallow: /zażółć'], new URL('https://a.example/zażółć').pathname, true],
    [['Disallow: /%7euser'], '/~user', true],
    [['Disallow: docs'], '/docs', false],
  ];
  for (const [rules, path, blocked] of cases) {
    assert.equal(robotsBlocksAgent(group(...rules), 'GPTBot', path), blocked, `${rules.join(' + ')} at ${path}`);
  }
});

test('a robots pattern with many wildcards is matched in linear time', () => {
  const robots = `User-agent: *\nDisallow: /${'a*'.repeat(20_000)}b$\n`;
  assert.equal(robotsBlocksAgent(robots, 'GPTBot', `/${'a'.repeat(5_000)}`), false);
});

test('the audit grades AI crawler access for the audited path', async () => {
  const robots = 'User-agent: GPTBot\nAllow: /\n\nUser-agent: *\nDisallow: /\nAllow: /docs\n';
  const fetchImpl = async (url) => new Response(
    new URL(url).pathname === '/robots.txt' ? robots : '<title>Page</title>',
    { status: 200, headers: { 'content-type': 'text/html' } },
  );
  const crawlerCheck = async (target) => {
    const report = await withPageFetch(() => auditUrl(target, fetchImpl));
    return report.checks.find((c) => c.id === 'ai_crawlers_allowed');
  };
  assert.equal((await crawlerCheck('https://a.example/docs')).pass, true);
  const home = await crawlerCheck('https://a.example/');
  assert.equal(home.pass, false);
  assert.match(home.detail, /ClaudeBot/);
  assert.doesNotMatch(home.detail, /GPTBot/);
});


test('llmsTxtShape requires an H1 and a following blockquote summary', () => {
  assert.deepEqual(audit.llmsTxtShape('# Title\n\n> Summary line\n'), { hasH1: true, hasSummary: true });
  assert.deepEqual(audit.llmsTxtShape('# Title\n\nno summary\n'), { hasH1: true, hasSummary: false });
  assert.deepEqual(audit.llmsTxtShape('just text\n'), { hasH1: false, hasSummary: false });
  assert.equal(audit.llmsTxtShape('> stray\n\n# Title\n').hasSummary, false);
});

test('parseJsonLd keeps only schema.org nodes and survives broken blocks', () => {
  const res = audit.parseJsonLd([
    '{"@context":"https://schema.org","@type":"Organization","name":"X"}',
    '[{"@context":"https://schema.org","@type":"WebSite"}]',
    '{"@context":"https://example.org","@type":"Thing"}',
    '{ broken',
  ]);
  assert.equal(res.schemaOrg.length, 2);
  assert.equal(res.errors.length, 1);
});

test('parseJsonLd counts @graph members, which carry the type instead of the container', () => {
  const res = audit.parseJsonLd([
    '{"@context":"https://schema.org","@graph":[{"@type":"WebSite","name":"X"},{"@type":"ItemList"}]}',
  ]);
  assert.equal(res.schemaOrg.length, 2);
  assert.deepEqual(res.schemaOrg.map((n) => n['@type']), ['WebSite', 'ItemList']);
  assert.ok(res.schemaOrg.every((n) => n['@context'] === 'https://schema.org'));
});

test('parseJsonLd keeps a typed @graph container alongside its members', () => {
  const res = audit.parseJsonLd([
    '{"@context":"https://schema.org","@type":"WebPage","@graph":[{"@type":"Organization"}]}',
  ]);
  assert.deepEqual(res.schemaOrg.map((n) => n['@type']), ['WebPage', 'Organization']);
});

test('parseJsonLd accepts an array @type', () => {
  const res = audit.parseJsonLd([
    '{"@context":"https://schema.org","@type":["Organization","LocalBusiness"],"name":"X"}',
  ]);
  assert.equal(res.schemaOrg.length, 1);
});

test('parseJsonLd still rejects untyped and non-schema.org nodes', () => {
  const res = audit.parseJsonLd([
    '{"@context":"https://schema.org","name":"no type"}',
    '{"@context":"https://schema.org","@type":[],"name":"empty type"}',
    '{"@context":"https://example.org","@graph":[{"@type":"Thing"}]}',
  ]);
  assert.equal(res.schemaOrg.length, 0);
});


test('formatAmount converts atomic units without floating point', () => {
  assert.equal(revenue.formatAmount('50000', 6), '0.05');
  assert.equal(revenue.formatAmount('1', 6), '0.000001');
  assert.equal(revenue.formatAmount('1000000', 6), '1');
  assert.equal(revenue.formatAmount('1500000', 6), '1.5');
  assert.equal(revenue.formatAmount('0', 6), '0');
  assert.equal(revenue.formatAmount('123456789012345678901', 6), '123456789012345.678901');
  assert.equal(revenue.formatAmount(undefined, 6), '0');
});

const ledgerRow = (over = {}) => ({
  ts: '2026-07-20T10:00:00.000Z',
  amount: '50000',
  decimals: 6,
  asset_name: 'USDC',
  network: 'eip155:84532',
  rail: 'testnet',
  resource: 'https://index.kc-it.pl/api/audit',
  transaction: `0x${'a'.repeat(64)}`,
  payer: '0x857b06519E91e3A54538791bDbb0E22373e36b66',
  ...over,
});

test('summarise totals, buckets and de-duplicates payers', () => {
  const out = revenue.summarise([
    ledgerRow(),
    ledgerRow({ ts: '2026-07-20T12:00:00.000Z', amount: '50000' }),
    ledgerRow({ ts: '2026-07-21T09:00:00.000Z', amount: '5000000', resource: 'https://index.kc-it.pl/upgrade', payer: '0xOTHER' }),
  ]);

  assert.equal(out.total, '5.1');
  assert.equal(out.settlements, 3);
  assert.equal(out.unique_payers, 2);
  assert.equal(out.by_day.length, 2);
  assert.deepEqual(out.by_day.map((d) => d.date), ['2026-07-20', '2026-07-21']);
  assert.equal(out.by_day[0].amount, '0.1');
  assert.equal(out.by_day[0].count, 2);
  assert.equal(out.by_resource[0].resource, 'https://index.kc-it.pl/upgrade');
  assert.equal(out.recent[0].ts, '2026-07-21T09:00:00.000Z');
  assert.equal(out.last_payment_at, '2026-07-21T09:00:00.000Z');
});

test('summarise survives an empty ledger without dividing by zero', () => {
  const out = revenue.summarise([]);
  assert.equal(out.total, '0');
  assert.equal(out.settlements, 0);
  assert.equal(out.unique_payers, 0);
  assert.equal(out.average, '0');
  assert.equal(out.last_payment_at, null);
  assert.deepEqual(out.by_day, []);
  assert.deepEqual(out.recent, []);
});

test('summarise skips malformed amounts rather than throwing', () => {
  const out = revenue.summarise([ledgerRow(), ledgerRow({ amount: 'not-a-number' })]);
  assert.equal(out.total, '0.05');
});

test('revenue feed fails closed when no dashboard token is configured', async () => {
  const res = await handleRevenue(new Request(`${BASE}/api/revenue.json`), {}, null);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, 'dashboard_not_enabled');
});

test('revenue feed rejects a missing or wrong bearer token', async () => {
  const env = { DASHBOARD_TOKEN: 'sekret', PAYMENTS: { list: async () => ({ keys: [] }) } };

  const none = await handleRevenue(new Request(`${BASE}/api/revenue.json`), env, null);
  assert.equal(none.status, 401);
  assert.match(none.headers.get('www-authenticate'), /Bearer/);

  const wrong = await handleRevenue(
    new Request(`${BASE}/api/revenue.json`, { headers: { authorization: 'Bearer nope' } }), env, null);
  assert.equal(wrong.status, 401);
});

test('revenue feed returns the ledger for a valid token', async () => {
  const env = {
    DASHBOARD_TOKEN: 'sekret',
    PAYMENTS: { list: async () => ({ keys: [{ name: 'revenue:x', metadata: ledgerRow() }], list_complete: true }) },
  };
  const res = await handleRevenue(
    new Request(`${BASE}/api/revenue.json`, { headers: { authorization: 'Bearer sekret' } }),
    env,
    resolveX402(CFG),
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.total, '0.05');
  assert.equal(body.rail.name, 'testnet');
  assert.equal(body.rail.live, false);
});

test('the token may also arrive as a query parameter', async () => {
  const env = { DASHBOARD_TOKEN: 'sekret', PAYMENTS: { list: async () => ({ keys: [] }) } };
  const res = await handleRevenue(new Request(`${BASE}/api/revenue.json?token=sekret`), env, null);
  assert.equal(res.status, 200);
});


const dashEnv = { DASHBOARD_TOKEN: 'sekret' };
const dashReq = (init) => new Request(`${BASE}/dashboard.html`, init);

test('authorizeDashboard reports disabled when no token is configured', () => {
  assert.equal(authorizeDashboard(dashReq(), {}).state, 'disabled');
});

test('authorizeDashboard denies an anonymous request', () => {
  assert.equal(authorizeDashboard(dashReq(), dashEnv).state, 'denied');
  assert.equal(authorizeDashboard(dashReq({ headers: { authorization: 'Bearer wrong' } }), dashEnv).state, 'denied');
  assert.equal(authorizeDashboard(new Request(`${BASE}/dashboard.html?token=wrong`), dashEnv).state, 'denied');
  assert.equal(authorizeDashboard(dashReq({ headers: { cookie: 'aipi_dash=wrong' } }), dashEnv).state, 'denied');
});

test('authorizeDashboard accepts cookie, bearer and query, and flags the query case', () => {
  assert.deepEqual(authorizeDashboard(dashReq({ headers: { cookie: 'aipi_dash=sekret' } }), dashEnv), { state: 'ok', viaQuery: false });
  assert.deepEqual(authorizeDashboard(dashReq({ headers: { authorization: 'Bearer sekret' } }), dashEnv), { state: 'ok', viaQuery: false });
  assert.deepEqual(authorizeDashboard(new Request(`${BASE}/dashboard.html?token=sekret`), dashEnv), { state: 'ok', viaQuery: true });
});

test('the cookie is found among other cookies, and is not confused by prefixes', () => {
  assert.equal(revenue.cookieValue(dashReq({ headers: { cookie: 'a=1; aipi_dash=sekret; b=2' } }), 'aipi_dash'), 'sekret');
  assert.equal(revenue.cookieValue(dashReq({ headers: { cookie: 'aipi_dash_other=sekret' } }), 'aipi_dash'), null);
  assert.equal(revenue.cookieValue(dashReq(), 'aipi_dash'), null);
});

test('token comparison is length-independent and exact', () => {
  assert.ok(revenue.tokensMatch('abc', 'abc'));
  assert.ok(!revenue.tokensMatch('abc', 'abd'));
  assert.ok(!revenue.tokensMatch('abc', 'abcd'));
  assert.ok(!revenue.tokensMatch('', ''.padEnd(1)));
  assert.ok(!revenue.tokensMatch(undefined, 'abc'));
});

test('sessionCookie is HttpOnly, Secure and SameSite=Strict', () => {
  const c = sessionCookie('sekret');
  assert.match(c, /^aipi_dash=sekret;/);
  assert.match(c, /HttpOnly/);
  assert.match(c, /Secure/);
  assert.match(c, /SameSite=Strict/);
});


test('stats shaping computes the agent share the migration exists to measure', () => {
  const body = stats.shape([
    { client_type: 'ai_agent', path_bucket: 'llms_txt', requests: '30' },
    { client_type: 'ai_crawler', path_bucket: 'home', requests: '20' },
    { client_type: 'browser', path_bucket: 'home', requests: '50' },
  ]);
  assert.equal(body.total_requests, 100);
  assert.equal(body.agent_share, 0.5);
  assert.deepEqual(Object.keys(body.by_client_type), ['browser', 'ai_agent', 'ai_crawler']);
});

test('stats shaping handles an empty dataset without dividing by zero', () => {
  const body = stats.shape([]);
  assert.equal(body.total_requests, 0);
  assert.equal(body.agent_share, 0);
});

test('stats report which hostname was asked, and do not invent one for old rows', () => {
  const body = stats.shape([
    { client_type: 'browser', path_bucket: 'apex_home', host: 'percall.dev', requests: '12' },
    { client_type: 'ai_agent', path_bucket: 'llms_txt', host: 'index.percall.dev', requests: '30' },
    { client_type: 'ai_agent', path_bucket: 'llms_txt', host: 'index.kc-it.pl', requests: '3' },
    { client_type: 'browser', path_bucket: 'home', requests: '55' },
    { client_type: 'browser', path_bucket: 'home', host: '', requests: '5' },
  ]);
  assert.deepEqual(body.by_host, {
    unrecorded: 60,
    'index.percall.dev': 30,
    'percall.dev': 12,
    'index.kc-it.pl': 3,
  });
  assert.equal(body.by_path.apex_home, 12, 'the portfolio page is countable on its own');
  assert.equal(body.total_requests, 105);
});


const CORPUS = [
  { slug: 'alpha-mcp', name: 'Alpha MCP Server', url: 'https://alpha.example', description: 'A search server.', category: 'mcp', pricing: 'free', tier: 'free', tags: ['search', 'mcp'] },
  { slug: 'beta-api', name: 'Beta API', url: 'https://beta.example', description: 'An API that wraps an MCP server for search.', category: 'api', pricing: 'paid', tier: 'verified', tags: ['api'] },
  { slug: 'gamma-agent', name: 'Gamma', url: 'https://gamma.example', description: 'An autonomous agent.', category: 'agent', pricing: 'freemium', tier: 'free', tags: ['agent'] },
];
const mcpCtx = { listings: CORPUS, base: BASE, scoreUrl: async (u) => ({ ok: true, url: u, letter: 'A', score: 100 }) };
const rpc = (body) => new Request(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('search ranks a name match above a description match', () => {
  const { hits } = searchListings(CORPUS, { q: 'alpha mcp' });
  assert.equal(hits[0].listing.slug, 'alpha-mcp');
  assert.ok(hits[0].score > hits[1].score);
});

test('search filters, limits, and orders stably within a score band', () => {
  assert.deepEqual(searchListings(CORPUS, { q: '', category: 'mcp' }).hits.map((h) => h.listing.slug), ['alpha-mcp']);
  assert.deepEqual(searchListings(CORPUS, { q: '', tag: 'agent' }).hits.map((h) => h.listing.slug), ['gamma-agent']);

  const limited = searchListings(CORPUS, { q: '', limit: 2 });
  assert.equal(limited.total, 3, 'total counts every match, not just the page');
  assert.equal(limited.hits.length, 2);
  assert.deepEqual(
    searchListings(CORPUS, { q: '' }).hits.map((h) => h.listing.slug),
    searchListings(CORPUS, { q: '' }).hits.map((h) => h.listing.slug),
  );
  assert.equal(searchListings(CORPUS, { q: '', limit: 9999 }).hits.length, 3);
});

test('a search that matches nothing still says what the corpus holds', async () => {
  const res = handleSearch(new URL(`${BASE}/api/search?q=zzzznotathing`), CORPUS, BASE);
  const body = await res.json();
  assert.equal(body.total, 0);
  assert.equal(body.corpus.listings, 3);
  assert.deepEqual(body.corpus.categories, ['agent', 'api', 'mcp']);
  assert.ok(body.register.endsWith('/llms.txt'), 'a dead end must point somewhere');
});

test('/ask answers an NLWeb query with schema.org objects', async () => {
  const res = await handleAsk(
    new Request(`${BASE}/ask`, { method: 'POST', body: JSON.stringify({ query: { text: 'Do you have any MCP servers?' } }) }),
    CORPUS, BASE,
  );
  const body = await res.json();
  assert.equal(body._meta.response_type, 'answer');
  assert.ok(body.results.length > 0, 'stop-words must not swallow the real term');
  assert.equal(body.results[0]['@context'], 'https://schema.org');
  assert.equal(body.results[0]['@type'], 'SoftwareApplication');
  assert.equal(body.results[0].name, 'Alpha MCP Server');
  assert.equal(body.results[0].subjectOf.url, `${BASE}/l/alpha-mcp.html`);
});

test('/ask accepts the shapes clients actually send, not only the spec one', async () => {
  const spec = await (await handleAsk(new Request(`${BASE}/ask`, { method: 'POST', body: '{"query":{"text":"agent"}}' }), CORPUS, BASE)).json();
  const bare = await (await handleAsk(new Request(`${BASE}/ask`, { method: 'POST', body: '{"query":"agent"}' }), CORPUS, BASE)).json();
  const get = await (await handleAsk(new Request(`${BASE}/ask?query=agent`), CORPUS, BASE)).json();
  assert.deepEqual(bare.results, spec.results);
  assert.deepEqual(get.results, spec.results);
});

test('/ask asks back when the question is empty, and refuses another corpus', async () => {
  const empty = await (await handleAsk(new Request(`${BASE}/ask`, { method: 'POST', body: '{}' }), CORPUS, BASE)).json();
  assert.equal(empty._meta.response_type, 'elicitation');
  assert.ok(empty.elicitation.length > 0);

  const wrong = await handleAsk(
    new Request(`${BASE}/ask`, { method: 'POST', body: '{"query":{"text":"x","site":"example.com"}}' }), CORPUS, BASE,
  );
  assert.equal(wrong.status, 400);
  assert.equal((await wrong.json())._meta.response_type, 'failure');
});

test('/ask summarizes by default, and mode=list opts out', async () => {
  const plain = await (await handleAsk(new Request(`${BASE}/ask`, { method: 'POST', body: '{"query":{"text":"mcp"}}' }), CORPUS, BASE)).json();
  assert.match(plain.summary, /Alpha MCP Server/);
  const get = await (await handleAsk(new Request(`${BASE}/ask?query=mcp`), CORPUS, BASE)).json();
  assert.match(get.summary, /Alpha MCP Server/);

  const listed = await (await handleAsk(new Request(`${BASE}/ask`, { method: 'POST', body: '{"query":{"text":"mcp"},"prefer":{"mode":"list"}}' }), CORPUS, BASE)).json();
  assert.equal(listed.summary, undefined);
  assert.equal((await (await handleAsk(new Request(`${BASE}/ask?query=mcp&mode=list`), CORPUS, BASE)).json()).summary, undefined);

  assert.deepEqual(listed.results, plain.results);
});

test('/ask points a miss at the catalogs instead of saying there is nothing', async () => {
  const miss = await (await handleAsk(new Request(`${BASE}/ask`, { method: 'POST', body: '{"query":{"text":"zzzznotathing"}}' }), CORPUS, BASE)).json();
  assert.equal(miss.results.length, 0);
  assert.match(miss.summary, /\/api\/x402\/search/);
  assert.match(miss.summary, /\/api\/mcp\/search/);
  assert.equal(miss.register, `${BASE}/llms.txt`);
});

test('MCP initialize declares tools and echoes the client protocol version', async () => {
  const body = await (await handleMcp(rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }), mcpCtx)).json();
  assert.equal(body.result.protocolVersion, '2025-03-26');
  assert.deepEqual(body.result.capabilities, { tools: { listChanged: false } });
  assert.equal(body.result.serverInfo.name, 'ai-product-index');
  assert.ok(body.result.instructions.includes('/llms.txt'));
});

test('MCP tools/list matches the tools the server card advertises', async () => {
  const body = await (await handleMcp(rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), mcpCtx)).json();
  const names = body.result.tools.map((t) => t.name);
  assert.deepEqual(names, ['search_products', 'get_product', 'score_url', 'search_x402_endpoints', 'search_mcp_servers', 'how_to_register']);
  assert.deepEqual(names, mcpTools(BASE).map((t) => t.name));
  for (const t of body.result.tools) assert.equal(t.inputSchema.type, 'object');
});

test('MCP tools/call runs search, get and score', async () => {
  const search = await (await handleMcp(rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_products', arguments: { query: 'mcp' } } }), mcpCtx)).json();
  assert.equal(JSON.parse(search.result.content[0].text).results[0].slug, 'alpha-mcp');

  const get = await (await handleMcp(rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_product', arguments: { slug: 'gamma-agent' } } }), mcpCtx)).json();
  assert.equal(JSON.parse(get.result.content[0].text).name, 'Gamma');

  const scored = await (await handleMcp(rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'score_url', arguments: { url: 'https://example.com' } } }), mcpCtx)).json();
  assert.equal(JSON.parse(scored.result.content[0].text).letter, 'A');
});

test('a failing MCP tool is a tool result, not a protocol error', async () => {
  const body = await (await handleMcp(rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_product', arguments: { slug: 'nope' } } }), mcpCtx)).json();
  assert.equal(body.error, undefined);
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /no listing with slug/);

  const boom = { ...mcpCtx, scoreUrl: async () => { throw new Error('upstream exploded'); } };
  const thrown = await (await handleMcp(rpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'score_url', arguments: { url: 'https://x.example' } } }), boom)).json();
  assert.equal(thrown.result.isError, true);
  assert.match(thrown.result.content[0].text, /upstream exploded/);
});

test('MCP handles notifications, batches, unknown methods and a stray GET', async () => {
  const notif = await handleMcp(rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), mcpCtx);
  assert.equal(notif.status, 202);
  assert.equal(await notif.text(), '');

  const batch = await (await handleMcp(rpc([
    { jsonrpc: '2.0', id: 'a', method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 'b', method: 'tools/list' },
  ]), mcpCtx)).json();
  assert.equal(batch.length, 2, 'the notification contributes no reply');
  assert.deepEqual(batch.map((r) => r.id), ['a', 'b']);

  const unknown = await (await handleMcp(rpc({ jsonrpc: '2.0', id: 8, method: 'resources/list' }), mcpCtx)).json();
  assert.equal(unknown.error.code, -32601);

  const get = await handleMcp(new Request(`${BASE}/mcp`), mcpCtx);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');

  const garbage = await handleMcp(new Request(`${BASE}/mcp`, { method: 'POST', body: 'not json' }), mcpCtx);
  assert.equal(garbage.status, 400);
  assert.equal((await garbage.json()).error.code, -32700);
});

test('every query surface the manifests advertise is actually routed', async () => {
  const manifest = JSON.parse(await readFile(new URL('../.well-known/agents.json', import.meta.url), 'utf8'));
  const card = JSON.parse(await readFile(new URL('../.well-known/mcp.json', import.meta.url), 'utf8'));
  const routed = ['/api/search', '/ask', '/mcp', '/api/x402/search', '/api/mcp/search', '/api/audit'];

  assert.equal(manifest.interfaces.mcp, `${BASE}/mcp`);
  assert.equal(manifest.interfaces.nlweb, `${BASE}/ask`);
  assert.equal(manifest.nlweb.endpoint, `${BASE}/ask`);
  assert.equal(card.remotes[0].url, `${BASE}/mcp`);
  assert.deepEqual(card.tools.map((t) => t.name), mcpTools(BASE).map((t) => t.name));

  const advertised = manifest.endpoints.map((e) => new URL(e.url).pathname);
  for (const path of routed) assert.ok(advertised.includes(path), `${path} is routed but not advertised`);
});

test('a natural-language answer drops the incidental matches a search keeps', () => {
  const polish = [
    { slug: 'auctions', name: 'Property Auctions', description: 'Polish municipal property auctions.', category: 'app', pricing: 'free', tags: ['property', 'poland'] },
    { slug: 'quiz', name: 'Headline Quiz', description: 'A polish newspaper guessing game.', category: 'app', pricing: 'free', tags: ['poland'] },
    { slug: 'cameras', name: 'Old Cameras', description: 'Polish catalog of film cameras.', category: 'app', pricing: 'free', tags: ['poland'] },
  ];
  const search = searchListings(polish, { q: 'polish property' });
  assert.equal(search.total, 3, '/api/search returns every match; the caller ranks and limits');

  const answered = searchListings(polish, { q: 'polish property', minScoreRatio: 0.5 });
  assert.deepEqual(answered.hits.map((h) => h.listing.slug), ['auctions']);
  assert.equal(answered.total, 1, 'total reflects what was offered, not what was scored');
});

test('term matching survives plurals and nominalisations, at a discount', () => {
  const service = [{
    slug: 'agent-readability-service', name: 'Agent Readability Service',
    description: 'Done-for-you agent readability: llms.txt, schema.org JSON-LD.',
    category: 'other', pricing: 'paid', tags: ['audit', 'llms-txt'],
  }];
  const hits = searchListings(service, { q: 'readable ai agents' }).hits;
  assert.equal(hits.length, 1);
  assert.ok(hits[0].score > 0);

  const both = [
    { slug: 'exact', name: 'Agent Directory', description: 'x', category: 'api', pricing: 'free', tags: [] },
    { slug: 'stemmed', name: 'Agentic Toolkit', description: 'x', category: 'api', pricing: 'free', tags: [] },
  ];
  assert.equal(searchListings(both, { q: 'agent' }).hits[0].listing.slug, 'exact');
});

test('stem matching does not pair short unrelated words', () => {
  const corpus = [{ slug: 'api-gw', name: 'API Gateway', description: 'Routing.', category: 'api', pricing: 'free', tags: [] }];
  assert.equal(searchListings(corpus, { q: 'sourdough' }).hits.length, 0);
  assert.equal(searchListings(corpus, { q: 'gatehouse' }).hits.length, 0);
});


const searchIndexFile = ({ rows, ...header }) => serializeSearchIndex(header, rows);
const X402_INDEX = {
  fetched: '2026-08-01',
  count: 4,
  fields: ['url', 'host', 'description', 'price', 'chain', 'method', 'x402_version'],
  rows: [
    ['https://a.example/weather', 'a.example', 'Weather forecast for any city.', 0.01, 'base', 'GET', 2],
    ['https://b.example/weather', 'b.example', 'Cheap weather data.', 0.001, 'base', 'GET', 1],
    ['https://c.example/price', 'c.example', 'Token price feed.', 0.05, 'solana', 'POST', 2],
    ['https://d.example/mystery', 'd.example', 'Weather, priced in an unknown token.', null, 'base', 'GET', 2],
  ],
};
const x402Env = {
  ASSETS: { fetch: async () => new Response(searchIndexFile(X402_INDEX), { headers: { 'content-type': 'application/json' } }) },
};
const x402Get = async (qs) => (await handleCatalogSearch('x402', new URL(`${BASE}/api/x402/search?${qs}`), x402Env, BASE)).json();

test('x402 search ranks by relevance, then by price', async () => {
  const body = await x402Get('q=weather');
  assert.equal(body.ok, true);
  assert.equal(body.results[0].url, 'https://b.example/weather');
  assert.equal(body.source, 'Coinbase CDP x402 Bazaar');
  assert.equal(body.catalog.endpoints, 4);
});

test('x402 search filters by chain, method and host', async () => {
  assert.deepEqual((await x402Get('chain=solana')).results.map((r) => r.host), ['c.example']);
  assert.deepEqual((await x402Get('method=POST')).results.map((r) => r.host), ['c.example']);
  assert.deepEqual((await x402Get('host=b.example')).results.map((r) => r.host), ['b.example']);
});


const withHealth = (health) => ({
  ASSETS: {
    fetch: async (req) => {
      if (new URL(req.url).pathname.endsWith('/health.json')) {
        return health
          ? new Response(JSON.stringify(health), { headers: { 'content-type': 'application/json' } })
          : new Response('not found', { status: 404 });
      }
      return new Response(searchIndexFile(X402_INDEX), { headers: { 'content-type': 'application/json' } });
    },
  },
});

test('an endpoint confirmed unreachable is flagged, not removed', async () => {
  discovery.resetCatalog();
  const env = withHealth({
    probed_at: '2026-08-01',
    unreachable: [
      { url: 'https://b.example/weather', reason: 'timeout', misses: 2, last_checked: '2026-07-25' },
      { url: 'https://a.example/weather', reason: 'timeout', misses: 1 },
    ],
  });
  const body = await (await handleCatalogSearch('x402', new URL(`${BASE}/api/x402/search?q=weather`), env, BASE)).json();

  assert.equal(body.results[0].url, 'https://b.example/weather');
  assert.equal(body.results[0].unreachable, true);
  assert.deepEqual(body.results[0].health, { state: 'failed', reason: 'timeout', misses: 2, last_checked: '2026-07-25' });
  assert.equal(body.results.find((r) => r.url === 'https://a.example/weather').health.misses, 1);
  assert.equal(body.results.length, 3, 'a flagged endpoint was dropped from results');
  assert.equal(body.results.find((r) => r.url === 'https://a.example/weather').unreachable, undefined);
  assert.equal(body.catalog.liveness_sampled, '2026-08-01');
  discovery.resetCatalog();
});

test('search works unchanged when liveness has never run', async () => {
  discovery.resetCatalog();
  const body = await (await handleCatalogSearch('x402', new URL(`${BASE}/api/x402/search?q=weather`), withHealth(null), BASE)).json();

  assert.equal(body.ok, true);
  assert.ok(body.results.every((r) => r.health.state === 'unknown'), 'no failure record must not imply a successful probe');
  assert.equal(body.results.length, 3);
  assert.ok(body.results.every((r) => r.unreachable === undefined));
  assert.equal(body.catalog.liveness, undefined);
  discovery.resetCatalog();
});

test('an unpriced x402 endpoint is excluded by a price filter, not treated as free', async () => {
  const cheap = await x402Get('q=weather&max_price=0.005');
  assert.deepEqual(cheap.results.map((r) => r.host), ['b.example']);
  const all = await x402Get('q=weather');
  assert.ok(all.results.some((r) => r.host === 'd.example'), 'it is still findable without a price filter');
  assert.equal(all.results.at(-1).host, 'd.example', 'and it sorts last, not first');
});

test('x402 search survives a missing catalog without poisoning later requests', async () => {
  discovery.resetCatalog();
  let attempts = 0;
  const flaky = {
    ASSETS: {
      async fetch() {
        attempts += 1;
        return attempts === 1
          ? new Response('nope', { status: 500 })
          : new Response(searchIndexFile(X402_INDEX), { headers: { 'content-type': 'application/json' } });
      },
    },
  };
  const url = new URL(`${BASE}/api/x402/search?q=weather`);
  const first = await handleCatalogSearch('x402', url, flaky, BASE);
  assert.equal(first.status, 503);
  assert.equal((await first.json()).code, 'catalog_unavailable');

  const second = await handleCatalogSearch('x402', url, flaky, BASE);
  assert.equal(second.status, 200);
});

test('the x402 catalog artifacts carry their provenance', async () => {
  const catalog = JSON.parse(await readFile(new URL('../api/x402/catalog.json', import.meta.url), 'utf8'));
  const idx = JSON.parse(await readFile(new URL('../api/x402/index.json', import.meta.url), 'utf8'));
  const partFiles = {};
  for (const part of catalog.parts) {
    const name = part.url.split('/').at(-1);
    const text = await readFile(new URL(`../api/x402/${name}`, import.meta.url), 'utf8');
    assert.ok(Buffer.byteLength(text) < MAX_ASSET_BYTES, `${name} must stay under the asset size limit`);
    partFiles[name] = JSON.parse(text);
    assert.equal(partFiles[name].count, part.count);
    assert.equal(partFiles[name].fetched, catalog.fetched);
  }
  catalog.endpoints = readCatalogEndpoints(catalog, (name) => partFiles[name]);
  assert.equal(catalog.endpoints.length, catalog.count);
  const st = JSON.parse(await readFile(new URL('../api/x402/stats.json', import.meta.url), 'utf8'));

  assert.match(catalog.$comment, /mirror/i);
  assert.match(catalog.$comment, /removed/i, 'a mirror needs a stated way out of it');
  assert.equal(catalog.source_url, st.source_url);
  assert.match(catalog.fetched, /^\d{4}-\d{2}-\d{2}$/);

  assert.equal(idx.count, catalog.count);
  assert.equal(idx.fetched, catalog.fetched);
  assert.equal(idx.rows.length, catalog.endpoints.length);
  assert.equal(idx.rows[0][0], catalog.endpoints[0].url);
  const urls = catalog.endpoints.map((e) => e.url);
  assert.deepEqual(urls, [...urls].sort((a, b) => a.localeCompare(b)));
});

test('the MCP catalog is scoped honestly and searchable by auth', async () => {
  const index = {
    fetched: '2026-08-01',
    count: 3,
    fields: ['url', 'host', 'name', 'title', 'description', 'transport', 'auth'],
    rows: [
      ['https://a.example/mcp', 'a.example', 'io.a/gh', 'GitHub Tools', 'Read and write GitHub issues.', 'streamable-http', 'required'],
      ['https://b.example/mcp', 'b.example', 'io.b/gh', 'Git Browser', 'Browse github repositories.', 'streamable-http', 'none'],
      ['https://c.example/sse', 'c.example', 'io.c/web', 'Web Fetch', 'Fetch a page.', 'sse', 'none'],
    ],
  };
  const env = { ASSETS: { fetch: async () => new Response(searchIndexFile(index)) } };
  const get = async (qs) => (await handleCatalogSearch('mcp', new URL(`${BASE}/api/mcp/search?${qs}`), env, BASE)).json();

  discovery.resetCatalog();
  const hits = await get('q=github');
  assert.equal(hits.total, 2);
  assert.equal(hits.source, 'Official MCP Registry (registry.modelcontextprotocol.io)');
  assert.equal(hits.catalog.servers, 3, 'each catalog names its own unit');

  assert.deepEqual((await get('q=github&auth=none')).results.map((r) => r.host), ['b.example']);
  assert.deepEqual((await get('transport=sse')).results.map((r) => r.host), ['c.example']);

  const st = JSON.parse(await readFile(new URL('../api/mcp/stats.json', import.meta.url), 'utf8'));
  assert.equal(st.scope.rule, 'active + latest + remotely callable');
  assert.ok(st.scope.excluded_packages_only > 0);
  assert.match(st.scope.note, /excluded/);
});

test('the published MCP catalog parts, search index and stats agree', async () => {
  const load = async (name) => {
    const text = await readFile(new URL(`../api/mcp/${name}`, import.meta.url), 'utf8');
    assert.ok(Buffer.byteLength(text) < MAX_ASSET_BYTES, `${name} must stay under the asset size limit`);
    return JSON.parse(text);
  };
  const [manifest, index, st] = await Promise.all(['catalog.json', 'index.json', 'stats.json'].map(load));
  const parts = {};
  for (const part of manifest.parts) {
    const name = part.url.split('/').at(-1);
    parts[name] = await load(name);
  }
  const servers = readCatalogEndpoints(manifest, (name) => parts[name], 'servers');
  assert.equal(servers.length, manifest.count);
  assert.equal(index.rows.length, manifest.count);
  assert.equal(st.remote_endpoints, manifest.count);
  assert.equal(index.fetched, manifest.fetched);
  assert.equal(index.rows[0][0], servers[0].url);
});

test('an unknown catalog is refused rather than guessed at', async () => {
  const res = await handleCatalogSearch('nope', new URL(`${BASE}/api/nope/search?q=x`), {}, BASE);
  assert.equal(res.status, 404);
  assert.equal((await res.json()).code, 'unknown_catalog');
});


test('every scored check has a published page, and vice versa', async () => {
  const { CHECK_META, SIGNAL_META, V2_WEIGHTS, CHECK_LABELS } = await import('../worker/audit.js');
  const files = (await readdir(new URL('../checks/', import.meta.url)))
    .filter((f) => f.endsWith('.html') && f !== 'index.html')
    .map((f) => f.replace(/\.html$/, '')).sort();
  const scored = [...Object.keys(CHECK_META), ...Object.keys(SIGNAL_META)].sort();

  assert.deepEqual(files, scored, 'checks/ and the scorer disagree about which checks exist');

  for (const id of Object.keys(SIGNAL_META)) {
    assert.ok(V2_WEIGHTS[id] > 0, `${id} has a page and a label but no v2 weight`);
  }
  for (const id of Object.keys(CHECK_META)) {
    assert.ok(CHECK_LABELS[id], `${id} is scored but has no human label`);
  }
});

test('the generated pages quote the data files rather than a copy of them', async () => {
  const read = async (p) => JSON.parse(await readFile(new URL(`../${p}`, import.meta.url), 'utf8'));
  const html = await readFile(new URL('../report.html', import.meta.url), 'utf8');
  const x402 = await read('api/x402/stats.json');
  const mcp = await read('api/mcp/stats.json');
  const fmt = (n) => Number(n).toLocaleString('en-US');

  assert.ok(html.includes(fmt(x402.endpoints)), `report does not quote the live endpoint count ${fmt(x402.endpoints)}`);
  assert.ok(html.includes(fmt(mcp.remote_endpoints)), 'report does not quote the live MCP count');
  assert.ok(html.includes(x402.fetched), 'report does not date its catalog figures');

  assert.ok(!/>0<\/div>\s*<div class="k">endpoints/.test(html), 'report rendered a zeroed catalog');
});

test('generated pages are all in the sitemap', async () => {
  const sitemap = await readFile(new URL('../sitemap.xml', import.meta.url), 'utf8');
  for (const p of ['/report.html', '/x402.html', '/mcp-servers.html', '/leaderboard.html', '/compare.html', '/checks/']) {
    assert.ok(sitemap.includes(`<loc>${BASE}${p}</loc>`), `${p} is missing from the sitemap`);
  }
  const checkPageCount = (sitemap.match(/\/checks\//g) ?? []).length;
  assert.ok(checkPageCount > 20, `expected a page per check in the sitemap, found ${checkPageCount}`);
});

test('the umbrella is reachable — sitemap entry plus a link from the pages agents read', async () => {
  const REAL = JSON.parse(await readFile(new URL('../site.config.json', import.meta.url), 'utf8'));
  const apex = `https://${REAL.apex_host}/`;

  const sitemap = await readFile(new URL('../sitemap.xml', import.meta.url), 'utf8');
  assert.ok(sitemap.includes(`<loc>${apex}</loc>`), 'the umbrella is in no sitemap');

  const index = withoutListingText(await readFile(new URL('../index.html', import.meta.url), 'utf8'));
  assert.ok(index.includes(`href="${apex}"`), 'index.html does not link to the umbrella');

  const llms = await readFile(new URL('../llms.txt', import.meta.url), 'utf8');
  assert.ok(llms.includes(apex), 'llms.txt does not name the umbrella');

  assert.ok(!index.includes('{{APEX}}') && !llms.includes('{{APEX}}'), 'unfilled APEX placeholder');
});

test('no published surface claims a check count the scorer does not run', async () => {
  const { CHECK_META, V2_WEIGHTS } = await import('../worker/audit.js');
  const expected = Object.keys(CHECK_META).length + Object.keys(V2_WEIGHTS).length;
  const root = new URL('../', import.meta.url);
  const surfaces = [
    'templates/index.html', 'llms.txt', '.well-known/agent-card.json', '.well-known/agents.json',
    '.well-known/agent.json', '.well-known/mcp.json', '.well-known/ai-plugin.json',
    '.well-known/agent-skills/grade-a-site/SKILL.md',
  ];

  for (const f of surfaces) {
    let text;
    try {
      text = await readFile(new URL(f, root), 'utf8');
    } catch {
      continue;
    }
    for (const [, n] of text.matchAll(/\b(\d+)\s+(?:weighted\s+|agent-readability\s+)?checks\b/g)) {
      assert.equal(Number(n), expected,
        `${f} claims ${n} checks; the default set runs ${expected}`);
    }
  }

  for (const tool of mcpTools(BASE)) {
    for (const [, n] of tool.description.matchAll(/\b(\d+)\s+(?:weighted\s+|agent-readability\s+)?checks\b/g)) {
      assert.equal(Number(n), expected,
        `MCP tool ${tool.name} claims ${n} checks; the default set runs ${expected}`);
    }
  }
});

test('every generated page actually says something', async () => {
  const root = new URL('../', import.meta.url);
  const files = [
    ...(await readdir(root)).filter((f) => f.endsWith('.html')),
    ...(await readdir(new URL('../checks/', import.meta.url))).map((f) => `checks/${f}`),
  ];

  for (const f of files) {
    const html = await readFile(new URL(`../${f}`, import.meta.url), 'utf8');
    const body = withoutListingText(html.slice(html.indexOf('<body>')));
    assert.doesNotMatch(body, /^\s*undefined\s*$/m, `${f}: renders a bare "undefined" as content`);
    assert.ok(!body.includes('[object Object]'), `${f}: renders "[object Object]"`);
    assert.match(body, /<h1[^>]*>[^<]/, `${f}: has no h1`);
    if (/<meta name="robots" content="noindex/.test(html)) continue;
    assert.ok(body.length > 1200, `${f}: body is ${body.length} bytes — too short to be a page`);
  }
});

test('no generated page publishes a meta description cut mid-thought', async () => {
  const root = new URL('../', import.meta.url);
  const files = [
    ...(await readdir(root)).filter((f) => f.endsWith('.html')),
    ...(await readdir(new URL('../checks/', import.meta.url))).map((f) => `checks/${f}`),
  ];
  assert.ok(files.length > 25, `expected the generated pages, found ${files.length}`);

  for (const f of files) {
    const html = await readFile(new URL(`../${f}`, import.meta.url), 'utf8');
    if (/<meta name="robots" content="noindex/.test(html)) continue;
    const meta = html.match(/<meta name="description" content="([^"]*)"/)?.[1];
    assert.ok(meta, `${f} has no meta description`);
    assert.ok(meta.length <= 160, `${f}: description is ${meta.length} chars`);
    assert.doesNotMatch(meta, /[\s,;:—–-]$/, `${f}: description ends mid-thought: …${meta.slice(-40)}`);

    const og = html.match(/<meta property="og:description" content="([^"]*)"/)?.[1];
    if (og !== undefined) assert.equal(og, meta, `${f}: og:description differs from the meta description`);
  }
});

test('the apex root serves the portfolio; every other apex path still redirects', async () => {
  const REAL = JSON.parse(await readFile(new URL('../site.config.json', import.meta.url), 'utf8'));
  const apex = REAL.apex_host;
  const REAL_BASE = REAL.base.replace(/\/+$/, '');
  assert.ok(apex, 'no apex_host configured');

  assert.equal(worker.canonicalRedirect(new URL(`https://${apex}/`)), null,
    'the apex root should be served, not redirected');
  assert.equal(worker.canonicalRedirect(new URL(`https://${apex}/index.html`)), null);

  for (const path of ['/llms.txt', '/robots.txt', '/api/index.json', '/l/x.html', '/report.html', '/checks/']) {
    const r = worker.canonicalRedirect(new URL(`https://${apex}${path}`));
    assert.ok(r, `${path} on the apex should redirect`);
    assert.equal(r.status, 308);
    assert.equal(r.headers.get('location'), `${REAL_BASE}${path}`);
  }

  const retired = REAL.host_aliases.find((h) => h !== apex);
  const rr = worker.canonicalRedirect(new URL(`https://${retired}/`));
  assert.ok(rr, `${retired} is retired and its root should still redirect`);
  assert.equal(rr.status, 308);
});

test('the apex page names the apex as its canonical, not the service host', async () => {
  const html = await readFile(new URL('../apex.html', import.meta.url), 'utf8');
  const apex = JSON.parse(await readFile(new URL('../site.config.json', import.meta.url), 'utf8')).apex_host;
  assert.match(html, new RegExp(`<link rel="canonical" href="https://${apex}/">`),
    'the apex page does not declare the apex as its canonical');
  assert.match(html, new RegExp(`<meta property="og:url" content="https://${apex}/">`));
  assert.ok(!html.includes('<h1>AI Product Index</h1>'), 'the apex is a portfolio page, not a copy of the index');
});

test('auditing the apex reads the apex page, not the index behind it', async () => {
  const REAL = JSON.parse(await readFile(new URL('../site.config.json', import.meta.url), 'utf8'));
  const canonicalHost = new URL(REAL.base).host;
  const apex = REAL.apex_host;

  assert.equal(score.canonicalTarget(`https://${apex}/`, REAL), `https://${canonicalHost}/apex.html`);
  assert.equal(score.canonicalTarget(`https://${apex}/index.html`, REAL), `https://${canonicalHost}/apex.html`);

  assert.equal(score.canonicalTarget(`https://${apex}/llms.txt`, REAL), `https://${canonicalHost}/llms.txt`);

  const retired = REAL.host_aliases.find((h) => h !== apex);
  assert.equal(score.canonicalTarget(`https://${retired}/`, REAL), `https://${canonicalHost}/`);

  assert.equal(score.canonicalTarget('https://example.com/', REAL), 'https://example.com/');
});

test('www belongs to the umbrella, and is never fetched by the Worker itself', async () => {
  const REAL = JSON.parse(await readFile(new URL('../site.config.json', import.meta.url), 'utf8'));
  const apex = REAL.apex_host;
  const canonicalHost = new URL(REAL.base).host;
  const www = `www.${apex}`;

  const root = worker.canonicalRedirect(new URL(`https://${www}/`));
  assert.equal(root.status, 308);
  assert.equal(root.headers.get('location'), `https://${apex}/`,
    'www should land on the umbrella, not on the service');

  const deep = worker.canonicalRedirect(new URL(`https://${www}/llms.txt`));
  assert.equal(deep.headers.get('location'), `${REAL.base.replace(/\/+$/, '')}/llms.txt`,
    'a deeper www path should reach the canonical host in one hop');

  assert.ok(REAL.host_aliases.includes(www),
    'www is attached to the Worker but missing from host_aliases — auditing it would 522');
  assert.equal(score.canonicalTarget(`https://${www}/llms.txt`, REAL), `https://${canonicalHost}/llms.txt`);
});


test('the avoid-lists separate what is confirmed from what is merely suspected', async () => {
  for (const f of ['api/x402/avoid.json', 'api/mcp/avoid.json']) {
    const j = JSON.parse(await readFile(new URL(`../${f}`, import.meta.url), 'utf8'));
    assert.equal(j.free, true);
    assert.ok(j.confidence.caveat.includes('rotating sample'), `${f} must state why confirmed is short`);
    for (const e of j.endpoints) assert.ok(e.misses >= 2, `${f}: a confirmed entry needs 2+ misses`);
    for (const e of j.suspected) assert.equal(e.misses, 1, `${f}: a suspected entry has exactly one miss`);
    assert.equal(j.counts.confirmed, j.endpoints.length);
    assert.equal(j.counts.suspected, j.suspected.length);
  }
});


test('a page of HTML is not a JSON document, however cheerfully it answers 200', async () => {
  const { __testing: audit } = await import('../worker/audit.js');
  const { jsonDoc, missing } = audit;

  const page = { ok: true, body: '<!doctype html><html><body>hello</body></html>', type: 'text/html' };
  assert.deepEqual(jsonDoc(page), { ok: false, soft404: true });

  assert.equal(jsonDoc({ ok: true, body: '{"name":"Example"}', type: 'application/json' }).ok, true);
  assert.equal(jsonDoc({ ok: true, body: '{"linkset":[]}', type: 'application/linkset+json' }).ok, true);

  assert.deepEqual(jsonDoc({ ok: false, body: 'Not Found', type: 'text/plain' }), { ok: false, soft404: false });

  assert.equal(jsonDoc({ ok: true, body: '"hello"', type: 'application/json' }).ok, false);
  assert.equal(jsonDoc({ ok: true, body: 'null', type: 'application/json' }).ok, false);

  assert.equal(jsonDoc({ ok: true, body: '{"a":1', truncated: true, type: 'application/json' }).ok, true);
  assert.equal(jsonDoc({ ok: true, body: '<!doctype ht', truncated: true, type: 'text/html' }).ok, false);

  assert.match(missing({ ok: false, soft404: true }, '/x'), /answers 200 but is not JSON/);
  assert.equal(missing({ ok: false, soft404: false }, '/x'), 'no /x');
});

async function workerModuleGraph() {
  const pending = [new URL('../worker/index.js', import.meta.url)];
  const modules = new Map();
  while (pending.length > 0) {
    const moduleUrl = pending.pop();
    if (modules.has(moduleUrl.href)) continue;
    const source = await readFile(moduleUrl, 'utf8');
    const specifiers = [...source.matchAll(/^\s*(?:import|export)\b[^'"]*?from\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]/gm)]
      .map((match) => match[1] ?? match[2]);
    modules.set(moduleUrl.href, specifiers);
    for (const specifier of specifiers) {
      if (specifier.startsWith('.') && /\.m?js$/.test(specifier)) pending.push(new URL(specifier, moduleUrl));
    }
  }
  return modules;
}

test('nothing the Worker bundles imports a Node built-in or bare package', async () => {
  const modules = await workerModuleGraph();
  assert.ok(modules.size > 5, 'the Worker import graph was not walked');
  const offenders = [...modules]
    .flatMap(([href, specifiers]) => specifiers
      .filter((specifier) => !specifier.startsWith('.'))
      .map((specifier) => `${href.split('/').slice(-2).join('/')} imports ${specifier}`));
  assert.deepEqual(offenders, [], 'workerd rejects the upload with "No such module" for these');
});
