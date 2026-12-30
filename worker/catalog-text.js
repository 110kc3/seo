export const MAX_SCORED_ROWS = 3000;
const MAX_SEPARATE_SCANS = 8;
const HEADER_CLOSING = ']}';

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const asciiOnly = (jsonText) => jsonText.replace(/[^\x20-\x7e]/g,
  (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function serializeSearchIndex(header, rows) {
  const head = asciiOnly(JSON.stringify(header)).slice(0, -1);
  const lines = rows.map((row) => asciiOnly(JSON.stringify(row))).join(',\n');
  return `${head},"rows":[\n${lines}\n${HEADER_CLOSING}\n`;
}

export function openSearchIndex(text) {
  const headerEnd = text.indexOf('\n');
  const { rows, ...header } = JSON.parse(text.slice(0, headerEnd) + HEADER_CLOSING);
  return { ...header, text, rowsStart: headerEnd + 1 };
}

function unitPattern(unit) {
  const variants = new Set([unit, unit.toLowerCase(), unit.toUpperCase()].filter((v) => v.length === 1));
  const sources = [...variants].map((v) => escapeRe(asciiOnly(JSON.stringify(v).slice(1, -1))));
  return /[\x20-\x7e]/.test(unit) ? escapeRe(JSON.stringify(unit).slice(1, -1)) : `(?:${sources.join('|')})`;
}

const literalPattern = (value) => value.split('').map(unitPattern).join('');

export const minimumSharedPrefix = (term) => Math.max(4, Math.ceil(term.length * 0.6));

const stemPattern = (term) => literalPattern(
  term.length < minimumSharedPrefix(term) ? term : term.slice(0, minimumSharedPrefix(term)));

function scanLines({ text, rowsStart }, pattern, limit, found = new Set()) {
  const matcher = new RegExp(pattern, 'gi');
  matcher.lastIndex = rowsStart;
  for (let match = matcher.exec(text); match; match = matcher.exec(text)) {
    const start = text.lastIndexOf('\n', match.index) + 1;
    const end = text.indexOf('\n', match.index);
    if (text[start] === '[') {
      if (found.size >= limit && !found.has(start)) return { found, capped: true };
      found.add(start);
    }
    matcher.lastIndex = end;
  }
  return { found, capped: false };
}

function scanBroadTerms(index, patterns, limit) {
  const leading = scanLines(index, patterns.map((p) => `"${p}`).join('|'), limit);
  if (!leading.capped) scanLines(index, patterns.join('|'), limit, leading.found);
  return leading.found;
}

function scanTerms(index, terms, limit) {
  const patterns = [...new Set(terms.map(stemPattern))];
  const together = scanLines(index, patterns.join('|'), limit);
  if (!together.capped) return { found: together.found, partial: false };

  const selective = patterns.length > 1 && patterns.length <= MAX_SEPARATE_SCANS
    ? patterns.map((pattern) => scanLines(index, pattern, limit)).filter((scan) => !scan.capped && scan.found.size)
    : [];
  const found = selective.length
    ? new Set(selective.flatMap((scan) => [...scan.found]))
    : scanBroadTerms(index, patterns, limit);
  return { found, partial: true };
}

function selectLines(index, { terms, host, fieldValues }, limit) {
  if (host) {
    const onHost = scanLines(index, literalPattern(host), limit);
    if (!onHost.capped) return { found: onHost.found, partial: false };
  }
  if (terms.length) return scanTerms(index, terms, limit);
  const pattern = fieldValues.length ? `"${literalPattern(fieldValues[0])}"` : '\\[';
  const { found, capped } = scanLines(index, pattern, limit);
  return { found, partial: capped };
}

function parseLine(text, start) {
  const end = text.indexOf('\n', start);
  return JSON.parse(text.slice(start, text[end - 1] === ',' ? end - 1 : end));
}

export function candidateRows(index, query, limit = MAX_SCORED_ROWS) {
  const { found, partial } = selectLines(index, query, limit);
  return { rows: [...found].map((start) => parseLine(index.text, start)), partial };
}
