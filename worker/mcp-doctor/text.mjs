import { fromByteText, toByteText, utf8ByteLength } from './bytes.mjs';
import { LEGACY_VERSIONS, MODERN_VERSION } from './rpc.mjs';

const UNSAFE_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const MARKDOWN_CHARACTERS = /[\\`*_{}[\]()#+\-!|~@:]/g;
const MIN_SECRET_LENGTH = 6;
const NON_TEXT_LABEL = '(not text)';
const HIDDEN = '[hidden]';
const VISIBLE_LENGTH = 10_000;
const MAX_ESCAPE_GROWTH = 12;
const MAX_DECODE_ROUNDS = 3;
const MAX_CODE_POINT = 0x10ffff;
const HTML_CHARACTERS = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const ESCAPES = /%([0-9a-f]{2})|\\u([0-9a-f]{4})|\\(["\\/])|&(?:(amp|lt|gt|quot|apos)|#(\d{1,7})|#x([0-9a-f]{1,6}));/gi;
const ALWAYS_VISIBLE = new RegExp(`\\[hidden\\]?|${[MODERN_VERSION, ...LEGACY_VERSIONS].join('|')}`, 'g');

export function toText(value) {
  if (value === undefined || value === null) return '';
  return typeof value === 'object' ? NON_TEXT_LABEL : String(value);
}

export function cleanText(value, maxLength = 200) {
  const text = toText(value).slice(0, maxLength * 4)
    .replace(UNSAFE_CHARACTERS, ' ')
    .replaceAll('##[', '# #[')
    .replace(/ {2,}/g, ' ')
    .trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

export function escapeMarkdown(value) {
  return cleanText(value, 1000)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(MARKDOWN_CHARACTERS, (character) => `&#${character.charCodeAt(0)};`);
}

export function workflowCommand(level, message) {
  const escaped = String(message).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  return `::${level}::${escaped}`;
}

export function createCleaner(secrets = []) {
  const longestSecret = Math.max(0, ...secrets.map(({ length }) => length));
  const scannedLength = VISIBLE_LENGTH + longestSecret * MAX_ESCAPE_GROWTH;
  return (value, maxLength) => cleanText(redact(toText(value).slice(0, scannedLength), secrets, VISIBLE_LENGTH), maxLength);
}

function withoutPrivateParts(text) {
  const [visible] = text.split(/[?#]/);
  const hidden = text.includes('?') ? '?[hidden]' : '';
  return `${visible.replace(/\/\/[^/]*@/, '//')}${hidden}`;
}

export function displayUrl(value, { base, clean = cleanText } = {}) {
  const text = toText(value);
  if (!URL.canParse(text, base)) return clean(withoutPrivateParts(text), 300);
  const { protocol, host, pathname, search } = new URL(text, base);
  return clean(`${protocol}${host ? `//${host}` : ''}${pathname}${search ? '?[hidden]' : ''}`, 300);
}

function querySecret(segment) {
  const [[name, value]] = new URLSearchParams(segment);
  const separator = segment.indexOf('=');
  const hasValue = !/^=*$/.test(value);
  const written = hasValue ? segment.slice(separator + 1) : segment.replace(/=*$/, '');
  return { plain: hasValue ? value : name, written };
}

const isSecretLength = (text) => text.length >= MIN_SECRET_LENGTH;

export function secretsFor(url, token = '') {
  const segments = new URL(url).search.slice(1).split('&').filter((segment) => /[^=]/.test(segment));
  const querySecrets = segments.map(querySecret).filter(({ plain }) => isSecretLength(plain));
  return [...new Set([token, ...querySecrets.flatMap(({ plain, written }) => [plain, written])])].filter(isSecretLength);
}


function unescapedBytes([escape, percentDigits, jsonDigits, jsonCharacter, htmlName, htmlDecimal, htmlHex]) {
  if (percentDigits) return String.fromCharCode(Number.parseInt(percentDigits, 16));
  if (jsonCharacter) return jsonCharacter;
  if (htmlName) return HTML_CHARACTERS[htmlName.toLowerCase()];
  const codePoint = htmlDecimal ? Number(htmlDecimal) : Number.parseInt(jsonDigits ?? htmlHex, 16);
  return codePoint <= MAX_CODE_POINT ? toByteText(String.fromCodePoint(codePoint)) : escape;
}

function decodeOnce({ text, offsets }) {
  const parts = [];
  const decodedOffsets = [];
  let copiedTo = 0;
  const copyUntil = (end) => {
    parts.push(text.slice(copiedTo, end));
    for (; copiedTo < end; copiedTo++) decodedOffsets.push(offsets[copiedTo]);
  };
  for (const match of text.matchAll(ESCAPES)) {
    copyUntil(match.index);
    const bytes = unescapedBytes(match);
    parts.push(bytes);
    for (let index = 0; index < bytes.length; index++) decodedOffsets.push(offsets[match.index]);
    copiedTo = match.index + match[0].length;
  }
  copyUntil(text.length);
  decodedOffsets.push(offsets[text.length]);
  return { text: parts.join(''), offsets: decodedOffsets };
}

function decodedLayers(byteText) {
  const layers = [{ text: byteText, offsets: Array.from({ length: byteText.length + 1 }, (_, index) => index) }];
  while (layers.length <= MAX_DECODE_ROUNDS) {
    const next = decodeOnce(layers.at(-1));
    if (next.text === layers.at(-1).text) break;
    layers.push(next);
  }
  return layers;
}

function rangesOf({ text, offsets }, wanted) {
  const ranges = [];
  for (let found = text.indexOf(wanted); found !== -1; found = text.indexOf(wanted, found + wanted.length)) {
    ranges.push({ start: offsets[found], end: offsets[found + wanted.length] });
  }
  return ranges;
}

function mergeRanges(ranges) {
  const merged = [];
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    const previous = merged.at(-1);
    if (previous && range.start < previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push(range);
  }
  return merged;
}

function searchForms(secret) {
  return [secret, secret.replaceAll(' ', '+')]
    .flatMap((form) => decodedLayers(toByteText(form)).map(({ text }) => text.toLowerCase()))
    .filter(isSecretLength);
}

function secretRanges(byteText, secrets) {
  const wantedForms = new Set(secrets.flatMap(searchForms));
  const layers = decodedLayers(byteText).map(({ text, offsets }) => ({ text: text.toLowerCase(), offsets }));
  const visible = [...byteText.matchAll(ALWAYS_VISIBLE)].map(({ 0: text, index }) => ({ start: index, end: index + text.length }));
  const isVisible = ({ start, end }) => visible.some((range) => range.start <= start && end <= range.end);
  const found = layers.flatMap((layer) => [...wantedForms].flatMap((form) => rangesOf(layer, form)));
  return mergeRanges(found.filter((range) => !isVisible(range)));
}

export function redact(value, secrets, visibleLength = value.length) {
  if (secrets.length === 0) return value.slice(0, visibleLength);
  const byteText = toByteText(value);
  const visibleEnd = utf8ByteLength(value.slice(0, visibleLength));
  const parts = [];
  let copiedTo = 0;
  for (const { start, end } of secretRanges(byteText, secrets)) {
    if (start >= visibleEnd) break;
    parts.push(fromByteText(byteText.slice(copiedTo, start)), HIDDEN);
    copiedTo = end;
  }
  return parts.join('') + fromByteText(byteText.slice(copiedTo, Math.max(copiedTo, visibleEnd)));
}
