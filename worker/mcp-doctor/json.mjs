import { utf8ByteLength } from './bytes.mjs';

export const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const stringBytes = (value) => utf8ByteLength(JSON.stringify(value));
const punctuationBytes = (itemCount) => 2 + Math.max(0, itemCount - 1);

export function jsonByteLength(root) {
  const waiting = [root];
  let total = 0;
  while (waiting.length > 0) {
    const value = waiting.pop();
    if (value === null || typeof value !== 'object') {
      total += stringBytes(value);
      continue;
    }
    const isList = Array.isArray(value);
    const keys = isList ? [] : Object.keys(value);
    total += punctuationBytes(isList ? value.length : keys.length);
    for (const key of keys) total += stringBytes(key) + 1;
    for (const child of isList ? value : Object.values(value)) waiting.push(child);
  }
  return total;
}
