export const MAX_SCORED_ROWS = 3000;
const MAX_SEPARATE_SCANS = 8;
const HEADER_CLOSING = ']}';
const JSON_VALUE = '(?:"(?:[^"\\\\]|\\\\.)*"|[^",]*)';
const WORD_START = '(?:(?<![a-z0-9])|(?<=\\\\(?:u[0-9a-f]{4}|[^u])))';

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

const stemLength = (term) => (term.length < minimumSharedPrefix(term) ? term.length : minimumSharedPrefix(term));

const stemPattern = (term) => literalPattern(term.slice(0, stemLength(term)));

function termPattern(term) {
  const stem = stemPattern(term);
  const rest = literalPattern(term.slice(stemLength(term)));
  return rest ? `${stem}(?:${rest}|(?<=${WORD_START}${stem}))` : stem;
}

function scanLines({ text, rowsStart, accepts = () => true }, pattern, limit, found = new Set()) {
  const matcher = new RegExp(pattern, 'gim');
  matcher.lastIndex = rowsStart;
  for (let match = matcher.exec(text); match; match = matcher.exec(text)) {
    const start = text.lastIndexOf('\n', match.index) + 1;
    const end = text.indexOf('\n', match.index);
    if (text[start] === '[' && accepts(text.slice(start, end))) {
      if (found.size >= limit && !found.has(start)) return { found, capped: true };
      found.add(start);
    }
    matcher.lastIndex = end;
  }
  return { found, capped: false };
}

function scanBroadTerms(index, terms, limit) {
  const leading = scanLines(index, terms.map((term) => `"${stemPattern(term)}`).join('|'), limit);
  if (!leading.capped) scanLines(index, terms.map(termPattern).join('|'), limit, leading.found);
  return leading.found;
}

function scanTerms(index, terms, limit) {
  const uniqueTerms = [...new Set(terms)];
  const together = scanLines(index, uniqueTerms.map(termPattern).join('|'), limit);
  if (!together.capped) return { found: together.found, partial: false };

  const selective = uniqueTerms.length > 1 && uniqueTerms.length <= MAX_SEPARATE_SCANS
    ? uniqueTerms.map((term) => scanLines(index, termPattern(term), limit)).filter((scan) => !scan.capped && scan.found.size)
    : [];
  const found = selective.length
    ? new Set(selective.flatMap((scan) => [...scan.found]))
    : scanBroadTerms(index, uniqueTerms, limit);
  return { found, partial: true };
}

function hostPattern({ fields }, host) {
  const precedingColumns = `(?:${JSON_VALUE},){${fields.indexOf('host')}}`;
  return `^\\[${precedingColumns}"[^"]*${literalPattern(host)}`;
}

function filterPatterns(index, { host, fieldValues }) {
  return [
    ...(host ? [hostPattern(index, host)] : []),
    ...fieldValues.map((value) => `"${literalPattern(value)}"`),
  ];
}

function acceptsPrice({ fields }, maxPrice) {
  const followingColumns = fields.length - 1 - fields.indexOf('price');
  const price = new RegExp(`,(-?\\d[^",]*)(?:,${JSON_VALUE}){${followingColumns}}\\],?$`);
  return (line) => Number(price.exec(line)?.[1] ?? NaN) <= maxPrice;
}

function acceptsEvery(index, patterns, maxPrice) {
  const matchers = patterns.map((pattern) => new RegExp(pattern, 'i'));
  const withinPrice = maxPrice === null ? () => true : acceptsPrice(index, maxPrice);
  return (line) => matchers.every((matcher) => matcher.test(line)) && withinPrice(line);
}

function selectLines(index, query, limit) {
  const filters = filterPatterns(index, query);
  for (const pattern of filters) {
    const { found, capped } = scanLines(index, pattern, limit);
    if (!capped) return { found, partial: false };
  }
  const filtered = { ...index, accepts: acceptsEvery(index, filters, query.maxPrice ?? null) };
  if (query.terms.length) return scanTerms(filtered, query.terms, limit);
  const { found, capped } = scanLines(filtered, filters[0] ?? '\\[', limit);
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
