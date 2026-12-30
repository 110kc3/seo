export const NOT_VERIFIED = 'not_verified';
const PAYMENT_REQUIRED = 402;
const FORBIDDEN = 403;

export async function requestUrl(url, { userAgent, fetchImpl = fetch, timeoutMs = 10_000 }) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(url, { redirect: 'follow', signal: ctl.signal, headers: { 'user-agent': userAgent } });
    await resp.body?.cancel().catch(() => {});
    return { status: resp.status };
  } catch (e) {
    return { error: e.cause?.code ?? e.name };
  } finally {
    clearTimeout(timer);
  }
}

export function pageError({ status, error }) {
  return error ?? (status < 400 ? null : `HTTP ${status}`);
}

export function livenessError(answer) {
  return [PAYMENT_REQUIRED, FORBIDDEN].includes(answer.status) ? null : pageError(answer);
}

export const pageCheck = ({ status }) => (status === FORBIDDEN ? NOT_VERIFIED : undefined);

export const siteRefusedAudit = (reason) => /audit_failed: HTTP 40[23]$/.test(reason);
