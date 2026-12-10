#!/usr/bin/env node
// Replay a rank snapshot from its archive and compare content hashes (#165).
//   node scripts/replay-rank-snapshot.mjs <archive.json> [...]
// Exit 0 when every archive reproduces its hash, 1 otherwise (differing rows
// are printed by subject).
import { readFileSync } from 'node:fs';
import { replaySnapshot } from '../worker/lib/rank-snapshot.js';

const files = process.argv.slice(2);
if (!files.length) {
  console.error('usage: node scripts/replay-rank-snapshot.mjs <archive.json> [...]');
  process.exit(2);
}
let failed = 0;
for (const f of files) {
  const archive = JSON.parse(readFileSync(f, 'utf8'));
  const r = await replaySnapshot(archive);
  if (r.match) {
    console.log(`MATCH     ${f}  ${r.actual}`);
  } else {
    failed++;
    console.log(`MISMATCH  ${f}\n  expected ${r.expected}\n  actual   ${r.actual}`);
    for (const d of r.diff?.rows || []) console.log(`  row ${d.subject}: ${d.change}${d.fields ? ' (' + d.fields.join(', ') + ')' : ''}`);
    for (const h of r.diff?.header || []) console.log(`  header ${h}`);
  }
}
process.exit(failed ? 1 : 0);
