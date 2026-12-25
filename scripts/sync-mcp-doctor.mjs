import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const [checkout, tag] = process.argv.slice(2);
if (!checkout || !tag) {
  console.error('Usage: node scripts/sync-mcp-doctor.mjs <mcp-doctor checkout> <release tag>');
  process.exit(2);
}

const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' });
const target = fileURLToPath(new URL('../worker/mcp-doctor/', import.meta.url));
const commit = git('rev-parse', `${tag}^{commit}`).trim();
const files = new Map();

function collect(name) {
  if (files.has(name)) return;
  const source = git('show', `${commit}:lib/${name}`);
  files.set(name, source);
  for (const [, imported] of source.matchAll(/from '\.\/([\w-]+\.mjs)'/g)) collect(imported);
}

collect('checks.mjs');
const license = git('show', `${commit}:LICENSE`);
const digest = (source) => createHash('sha256').update(source).digest('hex');
const names = [...files.keys()].sort();

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
for (const name of names) writeFileSync(`${target}${name}`, files.get(name));
writeFileSync(`${target}LICENSE`, license);
writeFileSync(`${target}source.json`, `${JSON.stringify({
  repository: 'https://github.com/110kc3/mcp-doctor', tag, commit,
  sha256: Object.fromEntries(names.map((name) => [name, digest(files.get(name))])),
}, null, 2)}\n`);
console.log(`copied ${names.length} files from ${tag} (${commit.slice(0, 7)})`);
