#!/usr/bin/env node
// Registry seed from the in-repo lists (#159).
//   node scripts/seed-registry.mjs --report   rewrite docs/data-contracts/registry-seed-report.md
//   node scripts/seed-registry.mjs --check    exit 1 if the report or the YAML/module parity drifts
// Reads only repository files. Writing to a database goes through
// applySeed() in worker/lib/registry-seed.js; this script never touches D1.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { planSeed, renderReport } from '../worker/lib/registry-seed.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REPORT_PATH = 'docs/data-contracts/registry-seed-report.md';

/**
 * Parser for _data/protocols.yml's exact shape. Any line it does not
 * recognise is an error, so a format change cannot drop entries silently.
 */
export function parseProtocolsYaml(text) {
  const out = [];
  let cur = null, inContracts = false, started = false;
  const unq = (v) => v.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  text.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\s+#.*$/, '').replace(/^\s*#.*$/, '');
    if (!line.trim()) return;
    let m;
    if (/^protocols:\s*$/.test(line)) { started = true; return; }
    if (!started) throw new Error(`protocols.yml:${i + 1}: content before 'protocols:'`);
    if ((m = /^  - slug:\s*(.+)$/.exec(line))) { cur = { slug: unq(m[1]), contracts: [] }; out.push(cur); inContracts = false; return; }
    if (cur && (m = /^    (name|category):\s*(.+)$/.exec(line))) { cur[m[1]] = unq(m[2]); inContracts = false; return; }
    if (cur && /^    contracts:\s*$/.test(line)) { inContracts = true; return; }
    if (cur && inContracts && (m = /^      - \{\s*(.*)\s*\}\s*$/.exec(line))) {
      const c = {};
      for (const part of m[1].split(/,(?=\s*[a-z_]+:)/)) {
        const kv = /^\s*([a-z_]+):\s*(.+?)\s*$/.exec(part);
        if (!kv) throw new Error(`protocols.yml:${i + 1}: bad contract field ${part}`);
        c[kv[1]] = kv[1] === 'chain_id' ? Number(unq(kv[2])) : unq(kv[2]);
      }
      cur.contracts.push(c);
      return;
    }
    throw new Error(`protocols.yml:${i + 1}: unrecognised line: ${raw}`);
  });
  return out;
}

/** RWA_TOKENS from the browser script, read as text (never evaluated). */
export function parseRwaTokens(text) {
  const start = text.indexOf('const RWA_TOKENS = {');
  if (start < 0) throw new Error('rwa-asset-score.js: RWA_TOKENS not found');
  const end = text.indexOf('\n  };', start);
  const out = {};
  for (const raw of text.slice(start, end).split('\n').slice(1)) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    const m = /^"(0x[0-9a-fA-F]{40})":\s*\{(.*)\},?$/.exec(line);
    if (!m) throw new Error(`rwa-asset-score.js: unrecognised RWA_TOKENS line: ${line}`);
    const meta = {};
    for (const f of m[2].matchAll(/([a-z]+):\s*"([^"]*)"/g)) meta[f[1]] = f[2];
    for (const k of ['symbol', 'name', 'issuer', 'category', 'chain']) if (!(k in meta)) throw new Error(`rwa-asset-score.js: ${m[1]} lacks ${k}`);
    out[m[1].toLowerCase()] = meta;
  }
  return out;
}

export async function readLists(root = ROOT) {
  const mod = (p) => import(pathToFileURL(path.join(root, p)).href);
  const [{ CHAINS }, { YIELD_TOKENS }, { PROTOCOLS }] = await Promise.all([
    mod('worker/lib/chains.js'), mod('worker/lib/defi-protocols.js'), mod('worker/lib/protocols-data.js'),
  ]);
  return {
    chains: CHAINS,
    protocols: parseProtocolsYaml(readFileSync(path.join(root, '_data/protocols.yml'), 'utf8')),
    protocolsModule: PROTOCOLS,
    yieldTokens: YIELD_TOKENS,
    rwaTokens: parseRwaTokens(readFileSync(path.join(root, 'assets/js/rwa-asset-score.js'), 'utf8')),
  };
}

/** YAML catalog vs the hand-mirrored module, entry by entry. */
export function protocolParity(yamlList, moduleList) {
  const diffs = [];
  const norm = (p) => ({
    name: p.name, category: p.category,
    contracts: (p.contracts || []).map((c) => `${c.chain_id}:${String(c.address).toLowerCase()}:${c.label ?? ''}`).sort().join('|'),
  });
  const y = new Map(yamlList.map((p) => [p.slug, norm(p)]));
  const m = new Map(moduleList.map((p) => [p.slug, norm(p)]));
  for (const slug of [...new Set([...y.keys(), ...m.keys()])].sort()) {
    if (!y.has(slug)) { diffs.push({ slug, field: '(entry)', yaml: null, module: 'present' }); continue; }
    if (!m.has(slug)) { diffs.push({ slug, field: '(entry)', yaml: 'present', module: null }); continue; }
    for (const f of ['name', 'category', 'contracts']) if (y.get(slug)[f] !== m.get(slug)[f]) diffs.push({ slug, field: f, yaml: y.get(slug)[f], module: m.get(slug)[f] });
  }
  return { status: diffs.length ? 'drift' : 'in-sync', differences: diffs };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const lists = await readLists();
  const report = renderReport(planSeed(lists), { sourceCommit: 'HEAD of the branch that changes the lists' });
  const parity = protocolParity(lists.protocols, lists.protocolsModule);
  if (process.argv.includes('--report')) {
    writeFileSync(path.join(ROOT, REPORT_PATH), report);
    console.log(`wrote ${REPORT_PATH}`);
  }
  if (process.argv.includes('--check')) {
    const current = readFileSync(path.join(ROOT, REPORT_PATH), 'utf8');
    let bad = 0;
    if (current !== report) { console.log(`drift: ${REPORT_PATH} is out of date (run --report)`); bad++; }
    if (parity.status !== 'in-sync') { for (const d of parity.differences) console.log(`drift: ${d.slug}.${d.field}`); bad++; }
    if (!bad) console.log('in-sync');
    process.exit(bad ? 1 : 0);
  }
}
