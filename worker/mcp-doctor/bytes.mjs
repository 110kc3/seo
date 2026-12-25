const CHUNK_SIZE = 8192;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

export const utf8ByteLength = (text) => encoder.encode(text).length;

export function toByteText(text) {
  const bytes = encoder.encode(text);
  let byteText = '';
  for (let start = 0; start < bytes.length; start += CHUNK_SIZE) {
    byteText += String.fromCharCode(...bytes.subarray(start, start + CHUNK_SIZE));
  }
  return byteText;
}

export const fromByteText = (byteText) => decoder.decode(Uint8Array.from(byteText, (character) => character.charCodeAt(0)));
