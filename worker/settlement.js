import { rpc, topicAddress, TRANSFER_TOPIC } from '../scripts/x402-receipt.mjs';

export const INTENT_PREFIX = 'x402:intent:';
const INTENT_RETENTION_SECONDS = 60 * 60 * 24 * 400;
const EXPIRY_MARGIN_SECONDS = 120;
const KV_RETRY_DELAY_MS = 1100;

const AUTHORIZATION_USED_TOPIC = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5';
const AUTHORIZATION_STATE_SELECTOR = '0xe94a0102';
const BLOCK_RATE_SAMPLE = 2000;
const SEARCH_BEFORE_SECONDS = 60;
const SEARCH_AFTER_SECONDS = 300;

const AMBIGUOUS_REASON = /timed?[\s_-]*out|unexpected|transaction_failed/i;
const AMBIGUOUS_CLIENT_ERRORS = new Set([408, 409]);

const hex = (number) => `0x${number.toString(16)}`;
const sameText = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

export async function persist(label, write) {
  for (const delay of [0, KV_RETRY_DELAY_MS]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      await write();
      return true;
    } catch (e) {
      console.error(`${label} failed: ${e.message}`);
    }
  }
  return false;
}

export const intentKeyFor = (network, nonce) => `${INTENT_PREFIX}${network}:${nonce.toLowerCase()}`;

export async function readIntent(kv, key) {
  const stored = await kv.get(key);
  return stored ? JSON.parse(stored) : null;
}

export function writeIntent(kv, key, intent) {
  return kv.put(key, JSON.stringify(intent), {
    metadata: intent.record,
    expirationTtl: INTENT_RETENTION_SECONDS,
  });
}

export function settlementOutcome({ status, json }) {
  if (json?.success === true) return 'settled';
  if (json?.transaction) return 'unknown';
  if (AMBIGUOUS_REASON.test(json?.errorReason ?? '')) return 'unknown';
  if (status >= 500 || AMBIGUOUS_CLIENT_ERRORS.has(status)) return 'unknown';
  return json?.success === false || status >= 400 ? 'rejected' : 'unknown';
}

export function authorizationExpired(authorization, now = Date.now()) {
  const validBefore = Number(authorization.validBefore);
  return Number.isFinite(validBefore) && now / 1000 > validBefore + EXPIRY_MARGIN_SECONDS;
}

async function settlementBlockRange(rail, attemptedAt) {
  const head = await rpc(rail.rpc_url, 'eth_getBlockByNumber', ['latest', false]);
  const headNumber = Number(head.number);
  const headTime = Number(head.timestamp);
  const sample = await rpc(rail.rpc_url, 'eth_getBlockByNumber', [hex(headNumber - BLOCK_RATE_SAMPLE), false]);
  const blocksPerSecond = BLOCK_RATE_SAMPLE / (headTime - Number(sample.timestamp));
  const blockAt = (seconds) => headNumber - Math.round((headTime - seconds) * blocksPerSecond);
  const attempted = Date.parse(attemptedAt) / 1000;
  return {
    from: blockAt(attempted - SEARCH_BEFORE_SECONDS),
    to: Math.min(blockAt(attempted + SEARCH_AFTER_SECONDS), headNumber - rail.min_confirmations + 1),
  };
}

function pairedTransfer(logs, { nonce, payTo, amount }) {
  const used = logs.find((log) => sameText(log.topics[0], AUTHORIZATION_USED_TOPIC) && sameText(log.topics[2], nonce));
  if (!used) return null;
  const transfer = logs.find((log) => sameText(log.topics[0], TRANSFER_TOPIC)
    && sameText(log.topics[2], topicAddress(payTo))
    && log.transactionHash === used.transactionHash
    && Number(log.logIndex) === Number(used.logIndex) + 1);
  return transfer && BigInt(transfer.data) === BigInt(amount) ? transfer : null;
}

export async function lookUpAuthorization(rail, { payer, nonce, amount, ts }) {
  try {
    const payerTopic = topicAddress(payer);
    const state = await rpc(rail.rpc_url, 'eth_call', [
      { to: rail.asset, data: `${AUTHORIZATION_STATE_SELECTOR}${payerTopic.slice(2)}${nonce.slice(2)}` },
      'latest',
    ]);
    if (BigInt(state) === 0n) return { state: 'unused' };

    const { from, to } = await settlementBlockRange(rail, ts);
    const logs = await rpc(rail.rpc_url, 'eth_getLogs', [{
      address: rail.asset,
      topics: [
        [AUTHORIZATION_USED_TOPIC, TRANSFER_TOPIC],
        payerTopic,
        [nonce, topicAddress(rail.payTo)],
      ],
      fromBlock: hex(from),
      toBlock: hex(to),
    }]);
    const transfer = pairedTransfer(logs, { nonce, payTo: rail.payTo, amount });
    return transfer ? { state: 'settled', transaction: transfer.transactionHash } : { state: 'unproven' };
  } catch (e) {
    console.error(`x402 settlement lookup failed: ${e.message}`);
    return { state: 'unproven' };
  }
}
