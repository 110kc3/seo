export const DEFAULT_LIMITS = Object.freeze({
  requestMs: 10_000,
  totalMs: 45_000,
  bodyBytes: 4_000_000,
  toolPages: 20,
  toolCount: 10_000,
  toolBytes: 16_000_000,
  metadataRedirects: 3,
});

export class BodyLimitError extends Error {}
export class CheckTimeError extends Error {}

export function createBudget(limits, now = Date.now) {
  const deadline = now() + limits.totalMs;
  const remaining = () => deadline - now();
  return {
    signal: () => AbortSignal.timeout(Math.max(1, Math.min(limits.requestMs, remaining()))),
    endsBeforeRequestLimit: () => remaining() < limits.requestMs,
  };
}

const isTimeout = (error) => error?.name === 'TimeoutError' || error?.name === 'AbortError';

export function reachedLimit(error, budgetEndsFirst) {
  if (error instanceof BodyLimitError) return 'size';
  if (!isTimeout(error)) return undefined;
  return budgetEndsFirst ? 'total-time' : 'request-time';
}

export function failureReason(error) {
  if (error instanceof BodyLimitError) return 'response is too large';
  if (isTimeout(error)) return 'timeout';
  return error?.cause?.code ?? error?.code ?? 'network error';
}

export function untilAborted(work, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new CheckTimeError());
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject);
  });
}

export function mediaType(response) {
  return (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
}

export async function discard(response) {
  await response.body?.cancel().catch(() => {});
}

async function* textChunks(response, maxBytes) {
  if (!response.body) return;
  const decoder = new TextDecoder();
  let received = 0;
  for await (const chunk of response.body) {
    received += chunk.length;
    if (received > maxBytes) throw new BodyLimitError();
    yield decoder.decode(chunk, { stream: true });
  }
  yield decoder.decode();
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function readText(response, maxBytes) {
  let text = '';
  for await (const chunk of textChunks(response, maxBytes)) text += chunk;
  return text;
}

function fieldValues(lines, field) {
  return lines.filter((line) => line.startsWith(`${field}:`)).map((line) => line.slice(field.length + 1).replace(/^ /, ''));
}

function messageData(lines) {
  const eventType = fieldValues(lines, 'event').at(-1) || 'message';
  return eventType === 'message' ? fieldValues(lines, 'data').join('\n') : '';
}

async function* textWithPlainLineBreaks(response, maxBytes) {
  let followsCarriageReturn = false;
  for await (const chunk of textChunks(response, maxBytes)) {
    if (!chunk) continue;
    const text = followsCarriageReturn && chunk.startsWith('\n') ? chunk.slice(1) : chunk;
    followsCarriageReturn = chunk.endsWith('\r');
    yield text.replace(/\r\n?/g, '\n');
  }
}

export async function* serverSentData(response, maxBytes) {
  let openLine = '';
  let eventLines = [];
  for await (const text of textWithPlainLineBreaks(response, maxBytes)) {
    const [lineEnd, ...laterLines] = text.split('\n');
    openLine += lineEnd;
    for (const laterLine of laterLines) {
      if (openLine) {
        eventLines.push(openLine);
      } else {
        const data = messageData(eventLines);
        eventLines = [];
        if (data) yield data;
      }
      openLine = laterLine;
    }
  }
}
