import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidateRows, openSearchIndex, serializeSearchIndex } from '../worker/catalog-text.js';

const FIELDS = ['url', 'host', 'title'];
const open = (rows) => openSearchIndex(serializeSearchIndex({ fetched: '2026-12-30', count: rows.length, fields: FIELDS }, rows));
const find = (index, query, limit) => candidateRows(index, { terms: [], host: '', fieldValues: [], ...query }, limit);
const row = (n, title) => [`https://h${n}.example/`, `h${n}.example`, title];

test('the index file stays valid JSON and keeps every value', () => {
  const rows = [row(1, 'Погода "now" \\ x'), row(2, '天气\nline'), row(3, null)];
  const text = serializeSearchIndex({ $comment: 'météo', fields: FIELDS }, rows);
  assert.deepEqual(JSON.parse(text), { $comment: 'météo', fields: FIELDS, rows });
  assert.match(text, /^[\x20-\x7e\n]*$/);
});

test('terms match without regard to case, script or JSON escapes', () => {
  const rows = [row(1, 'ПОГОДА сегодня'), row(2, 'say "hi"'), row(3, 'C++ tools'), row(4, 'Translation'), row(5, 'other')];
  const index = open(rows);
  for (const [term, expected] of [['погода', 0], ['"hi"', 1], ['c++', 2], ['translate', 3]]) {
    assert.deepEqual(find(index, { terms: [term] }).rows, [rows[expected]], term);
  }
});

test('header text is never returned as a row', () => {
  assert.deepEqual(find(open([row(1, 'a')]), { terms: ['fetched'] }), { rows: [], partial: false });
});

test('a common word does not hide the rows of a rare word', () => {
  const rows = [...Array.from({ length: 50 }, (_, n) => row(n, 'server tool')), row(99, 'zebra server')];
  const { rows: found, partial } = find(open(rows), { terms: ['server', 'zebra'] }, 10);
  assert.deepEqual(found, [rows.at(-1)]);
  assert.equal(partial, true);
});

test('a broad query is capped and prefers fields that start with the word', () => {
  const rows = [...Array.from({ length: 50 }, (_, n) => row(n, 'a server')), row(99, 'Server')];
  const { rows: found, partial } = find(open(rows), { terms: ['server'] }, 10);
  assert.equal(found.length, 10);
  assert.deepEqual(found[0], rows.at(-1));
  assert.equal(partial, true);
});

test('filters without words select by host or by exact value', () => {
  const rows = [row(1, 'none'), row(2, 'nonesuch')];
  const index = open(rows);
  assert.deepEqual(find(index, { host: 'h2.' }).rows, [rows[1]]);
  assert.deepEqual(find(index, { fieldValues: ['none'] }).rows, [rows[0]]);
  assert.equal(find(index, {}).rows.length, 2);
});

test('a selective filter returns every matching row of a broad query', () => {
  const rows = [...Array.from({ length: 50 }, (_, n) => row(n, 'server')), row(98, 'sse'), row(99, 'sse')];
  const index = open(rows);
  for (const query of [{ terms: ['example'], fieldValues: ['sse'] }, { fieldValues: ['server', 'sse'] }]) {
    assert.deepEqual(find(index, query, 10), { rows: rows.slice(-2), partial: false });
  }
});

test('the row limit counts only rows that pass common filters', () => {
  const rows = Array.from({ length: 60 }, (_, n) => [`https://h${n}.example/`, n % 2 ? 'api.example' : 'www.example', n % 3 ? 'none' : 'required']);
  const index = open(rows);
  for (const terms of [[], ['example']]) {
    const { rows: found, partial } = find(index, { terms, host: 'api.', fieldValues: ['none'] }, 15);
    assert.equal(found.length, 15);
    assert.ok(found.every(([, host, auth]) => host === 'api.example' && auth === 'none'));
    assert.equal(partial, true);
  }
});

test('a host filter reads only the host column', () => {
  const rows = [...Array.from({ length: 50 }, (_, n) => row(n, 'api. docs')), ['https://x/"q",', 'api.example', 'x']];
  assert.deepEqual(find(open(rows), { host: 'api.' }, 10), { rows: [rows.at(-1)], partial: false });
});

test('a stem inside another word does not use the row limit', () => {
  const rows = [...Array.from({ length: 50 }, (_, n) => row(n, 'an observatory')), row(98, 'mcpserver'), row(99, 'météo—service')];
  assert.deepEqual(find(open(rows), { terms: ['server'] }, 10), { rows: rows.slice(-2), partial: false });
});

test('the row limit counts only rows within the price', () => {
  const fields = ['url', 'host', 'description', 'price', 'chain'];
  const priced = (n, price, description = 'data, "1,2"') => [`https://h${n}.example/`, `h${n}.example`, description, price, 'base'];
  const cheap = [priced(97, 0.01), priced(98, 1e-7), priced(99, 0, 'data],')];
  const rows = [...Array.from({ length: 50 }, (_, n) => priced(n, n % 2 ? 5 : null)), ...cheap];
  const index = openSearchIndex(serializeSearchIndex({ fields }, rows));
  for (const query of [{}, { terms: ['data'] }, { fieldValues: ['base'] }]) {
    assert.deepEqual(find(index, { ...query, maxPrice: 0.01 }, 10), { rows: cheap, partial: false });
  }
  assert.deepEqual(find(index, { maxPrice: NaN }, 10), { rows: [], partial: false });
});
