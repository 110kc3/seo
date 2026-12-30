import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const PART_BUDGET_BYTES = 12 * 1024 * 1024;
const PART_FILE = /^catalog-\d+\.json$/;

export const partFileName = (number) => `catalog-${number}.json`;

export function splitIntoParts(endpoints, budgetBytes = PART_BUDGET_BYTES) {
  const parts = [];
  let current = [];
  let currentBytes = 0;
  for (const endpoint of endpoints) {
    const bytes = Buffer.byteLength(JSON.stringify(endpoint)) + 2;
    if (current.length && currentBytes + bytes > budgetBytes) {
      parts.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(endpoint);
    currentBytes += bytes;
  }
  if (current.length) parts.push(current);
  return parts;
}

export function serializePart(header, entries, entriesKey = 'endpoints') {
  const lines = entries.map((entry) => JSON.stringify(entry)).join(',\n');
  const head = JSON.stringify(header).slice(0, -1);
  return `${head},"${entriesKey}":[\n${lines}\n]}\n`;
}

export function catalogManifest({ comment, source, sourceUrl, fetched, publicBase, parts }) {
  return {
    $comment: comment,
    source,
    source_url: sourceUrl,
    fetched,
    count: parts.reduce((sum, part) => sum + part.length, 0),
    parts: parts.map((endpoints, index) => ({
      url: `${publicBase}/${partFileName(index + 1)}`,
      count: endpoints.length,
      first: endpoints[0].url,
      last: endpoints.at(-1).url,
    })),
  };
}

export function writeCatalogParts(dir, { comment, source, sourceUrl, fetched, publicBase, endpoints, budgetBytes, entriesKey }) {
  const parts = splitIntoParts(endpoints, budgetBytes);
  const keep = new Set(parts.map((_, index) => partFileName(index + 1)));
  for (const name of readdirSync(dir)) {
    if (PART_FILE.test(name) && !keep.has(name)) rmSync(join(dir, name));
  }
  parts.forEach((partEndpoints, index) => {
    const header = {
      $comment: `Part ${index + 1} of ${parts.length} of the catalog described by catalog.json in this directory.`,
      source_url: sourceUrl,
      fetched,
      part: index + 1,
      of: parts.length,
      count: partEndpoints.length,
    };
    writeFileSync(join(dir, partFileName(index + 1)), serializePart(header, partEndpoints, entriesKey));
  });
  const manifest = catalogManifest({ comment, source, sourceUrl, fetched, publicBase, parts });
  writeFileSync(join(dir, 'catalog.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export function readCatalogEndpoints(manifest, readPart, entriesKey = 'endpoints') {
  return manifest.parts.flatMap((part) => readPart(part.url.split('/').at(-1))[entriesKey]);
}
