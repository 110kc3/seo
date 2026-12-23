
import { INTENT_PREFIX } from './settlement.js';

const PREFIX = 'revenue:';
const RETENTION_SECONDS = 60 * 60 * 24 * 400;
const MAX_RECORDS = 1000;
const RECENT_LIMIT = 50;

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body, null, 2) + '\n', {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

export async function recordSettlement(env, record) {
  if (!env?.PAYMENTS) return false;
  try {
    const ts = record.ts ?? new Date().toISOString();
    const key = `${PREFIX}${ts}:${String(record.transaction ?? '').slice(2, 12)}`;
    await env.PAYMENTS.put(key, '', {
      metadata: {
        ts,
        amount: String(record.amount ?? '0'),
        decimals: record.decimals ?? 6,
        asset_name: record.asset_name ?? 'USDC',
        network: record.network ?? '',
        rail: record.rail ?? '',
        resource: record.resource ?? '',
        transaction: record.transaction ?? '',
        payer: record.payer ?? '',
        nonce: record.nonce ?? '',
      },
      expirationTtl: RETENTION_SECONDS,
    });
    return true;
  } catch (e) {
    console.error(`revenue record for ${record.transaction} failed: ${e.message}`);
    return false;
  }
}

export function formatAmount(atomic, decimals) {
  const digits = String(atomic ?? '0').replace(/\D/g, '') || '0';
  if (!decimals) return digits;
  const padded = digits.padStart(decimals + 1, '0');
  const whole = padded.slice(0, -decimals);
  const frac = padded.slice(-decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

export function summarise(records) {
  const sorted = [...records].sort((a, b) => (a.ts < b.ts ? 1 : -1));
  const decimals = sorted[0]?.decimals ?? 6;

  let totalAtomic = 0n;
  const byDay = new Map();
  const byResource = new Map();
  const payers = new Set();

  for (const r of sorted) {
    let amount;
    try {
      amount = BigInt(String(r.amount ?? '0'));
    } catch {
      continue;
    }
    totalAtomic += amount;
    if (r.payer) payers.add(r.payer.toLowerCase());

    const day = String(r.ts ?? '').slice(0, 10);
    const dayRow = byDay.get(day) ?? { date: day, atomic: 0n, count: 0 };
    dayRow.atomic += amount;
    dayRow.count += 1;
    byDay.set(day, dayRow);

    const res = r.resource || 'unknown';
    const resRow = byResource.get(res) ?? { resource: res, atomic: 0n, count: 0 };
    resRow.atomic += amount;
    resRow.count += 1;
    byResource.set(res, resRow);
  }

  const settlements = sorted.length;
  const expand = (rows, key) => rows.map((r) => ({
    [key]: r[key],
    amount_atomic: r.atomic.toString(),
    amount: formatAmount(r.atomic.toString(), decimals),
    count: r.count,
  }));

  return {
    currency: sorted[0]?.asset_name ?? 'USDC',
    decimals,
    total_atomic: totalAtomic.toString(),
    total: formatAmount(totalAtomic.toString(), decimals),
    settlements,
    unique_payers: payers.size,
    average: settlements ? formatAmount((totalAtomic / BigInt(settlements)).toString(), decimals) : formatAmount('0', decimals),
    last_payment_at: sorted[0]?.ts ?? null,
    by_day: expand([...byDay.values()].sort((a, b) => (a.date < b.date ? -1 : 1)), 'date'),
    by_resource: expand([...byResource.values()].sort((a, b) => (b.atomic > a.atomic ? 1 : -1)), 'resource'),
    recent: sorted.slice(0, RECENT_LIMIT).map((r) => ({
      ts: r.ts,
      amount: formatAmount(r.amount, r.decimals ?? decimals),
      resource: r.resource,
      transaction: r.transaction,
      payer: r.payer,
      network: r.network,
    })),
  };
}

async function listUnconfirmed(kv, records) {
  const listed = await kv.list({ prefix: INTENT_PREFIX, limit: MAX_RECORDS });
  const recordedNonces = new Set(records.map((r) => r.nonce).filter(Boolean));
  return (listed.keys ?? [])
    .map((k) => k.metadata)
    .filter((intent) => intent && !recordedNonces.has(intent.nonce))
    .map(({ ts, amount, decimals, resource, payer, nonce, network }) => ({
      ts, amount: formatAmount(amount, decimals), resource, payer, nonce, network,
    }));
}

export const COOKIE = 'aipi_dash';

function tokensMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function authorizeOperationsBearer(request, env) {
  const token = (request.headers.get('authorization') ?? '').match(/^Bearer\s+(.+)$/i)?.[1];
  return Boolean(env?.DASHBOARD_TOKEN && token && tokensMatch(token, env.DASHBOARD_TOKEN));
}

function cookieValue(request, name) {
  const header = request.headers.get('cookie') ?? '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

export function authorizeDashboard(request, env) {
  const expected = env?.DASHBOARD_TOKEN;
  if (!expected) return { state: 'disabled' };

  if (tokensMatch(cookieValue(request, COOKIE) ?? '', expected)) return { state: 'ok', viaQuery: false };

  const bearer = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (bearer && tokensMatch(bearer, expected)) return { state: 'ok', viaQuery: false };

  const query = new URL(request.url).searchParams.get('token') ?? '';
  if (query && tokensMatch(query, expected)) return { state: 'ok', viaQuery: true };

  return { state: 'denied' };
}

export function sessionCookie(token) {
  return `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200`;
}

export async function handleRevenue(request, env, rail) {
  const auth = authorizeDashboard(request, env);
  if (auth.state === 'disabled') {
    return json({
      ok: false,
      code: 'dashboard_not_enabled',
      error: 'revenue reporting is not configured — set the DASHBOARD_TOKEN secret to enable it',
    }, 503);
  }
  if (auth.state === 'denied') {
    return json({ ok: false, code: 'unauthorized', error: 'valid bearer token required' }, 401, {
      'www-authenticate': 'Bearer realm="revenue"',
    });
  }

  let listed;
  let records;
  let unconfirmed;
  try {
    listed = await env.PAYMENTS.list({ prefix: PREFIX, limit: MAX_RECORDS });
    records = (listed.keys ?? []).map((k) => k.metadata).filter(Boolean);
    unconfirmed = await listUnconfirmed(env.PAYMENTS, records);
  } catch (e) {
    return json({ ok: false, code: 'ledger_unavailable', error: e.message }, 502);
  }

  return json({
    ok: true,
    generated_at: new Date().toISOString(),
    rail: rail ? { name: rail.rail, network: rail.network, live: rail.network === 'eip155:8453', explorer: rail.explorer } : null,
    truncated: Boolean(listed.list_complete === false),
    ...summarise(records),
    unconfirmed,
  });
}

export const __testing = { PREFIX, summarise, formatAmount, tokensMatch, cookieValue };
