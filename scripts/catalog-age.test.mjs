import { test } from 'node:test';
import assert from 'node:assert/strict';
import { staleCatalogs } from './catalog-age.mjs';

const now = new Date('2026-12-28T13:00:00Z');

test('one missed weekly refresh is tolerated and two are reported', () => {
  const names = (fetched) => staleCatalogs([{ name: 'mcp', fetched }], now).map((catalog) => catalog.name);
  assert.deepEqual(names('2026-12-28'), []);
  assert.deepEqual(names('2026-12-21'), []);
  assert.deepEqual(names('2026-12-14'), ['mcp']);
  assert.deepEqual(names('2026-09-07'), ['mcp']);
  assert.deepEqual(names(undefined), ['mcp'], 'a missing date must not count as fresh');
});
