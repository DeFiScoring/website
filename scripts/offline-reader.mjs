#!/usr/bin/env node
// Isolated CLI (#870). Reads only a local file and uses the native checksum.
// Usage: node scripts/offline-reader.mjs packet.json [--now ISO]
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { canonicalJson } from '../assets/js/pro/canon.js';
import { readPacket as readOfflinePacket, MAX_PACKET_BYTES } from '../assets/js/pro/offline-reader.js';

export { KNOWN_SCHEMAS, MAX_AGE_MS } from '../assets/js/pro/offline-reader.js';

export function readPacket(text, options = {}) {
  return readOfflinePacket(text, {
    ...options,
    digest: (body) => 'sha256:' + createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex'),
  });
}

if (process.argv[1] === import.meta.filename) {
  const file = process.argv[2];
  const i = process.argv.indexOf('--now');
  const now = i > 0 ? Date.parse(process.argv[i + 1]) : Date.now();
  let result = { state: 'unreadable', shown: null };
  try {
    const stat = statSync(file);
    if (stat.isFile() && stat.size <= MAX_PACKET_BYTES) result = readPacket(readFileSync(file, 'utf8'), { now });
  } catch { /* A missing or unreadable file has no displayed payload. */ }
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.state === 'checksum_ok' && result.matches_published ? 0 : 2;
}
