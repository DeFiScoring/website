#!/usr/bin/env node
/*
 * Refresh _data/scores.yml from the live Cloudflare Worker.
 *
 * Reads the protocol catalog from _data/protocols.yml, calls the deployed
 * Worker's /api/score/:slug endpoint for each protocol, and writes the
 * composite scores to _data/scores.yml. The file is a snapshot of the moment
 * it was run, with no freshness guarantee; live scores come from the Worker.
 *
 * Run locally:  node scripts/refresh-scores.mjs
 * No scheduler runs this, and no template reads _data/scores.yml (#84).
 * JavaScript replaces the former Python helper under the #530 toolchain
 * decision (JavaScript only); it needs no dependency beyond package-lock.json.
 * Env vars:
 *   WORKER_BASE_URL   Worker origin (default: https://defiscoring.com)
 *   REQUEST_TIMEOUT   Per-request timeout seconds (default: 20)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROTOCOLS_FILE = path.join(ROOT, '_data', 'protocols.yml');
const SCORES_FILE = path.join(ROOT, '_data', 'scores.yml');

export const HEADER = [
  '# Written by scripts/refresh-scores.mjs, a manual local helper — DO NOT EDIT BY HAND.',
  '# Nothing refreshes it on a schedule and no template reads site.data.scores,',
  '# so it carries no freshness contract (#84). Live scores come from the Worker.',
  '',
  '',
].join('\n');

export function loadProtocols(file = PROTOCOLS_FILE) {
  const data = yaml.load(fs.readFileSync(file, 'utf8')) || {};
  const protocols = data.protocols || [];
  if (!protocols.length) throw new Error(`No protocols found in ${file}`);
  return protocols;
}

export function toRecord(slug, name, category, payload) {
  const pillars = payload.pillars || {};
  const trust = pillars.trust || {};
  const liveness = pillars.liveness || {};
  const security = pillars.security || null;
  return {
    slug,
    name,
    category,
    score: payload.score ?? null,
    band: payload.band ?? null,
    tvl_usd: liveness.tvl_usd ?? null,
    tvl_change_7d_pct: liveness.tvl_change_7d_pct ?? null,
    audit_count: trust.audit_count ?? null,
    age_days: trust.age_days ?? null,
    security_real: security ? Boolean(security.real) : false,
    fetched_at: payload.timestamp ?? null,
    cached: Boolean(payload.cached),
  };
}

export function placeholder(slug, name, category) {
  return {
    slug, name, category,
    score: null, band: 'unknown', tvl_usd: null, tvl_change_7d_pct: null,
    audit_count: null, age_days: null, security_real: false,
    fetched_at: null, cached: false, error: true,
  };
}

/** The YAML document, header included. `generatedAt` is passed in so the output is testable. */
export function render({ generatedAt, worker, rows, failures }) {
  const output = {
    generated_at: generatedAt,
    worker,
    protocol_count: rows.length,
    failure_count: failures.length,
    failures,
    scores: rows,
  };
  return HEADER + yaml.dump(output, { sortKeys: false, lineWidth: 120 });
}

async function fetchScore(base, slug, timeoutMs) {
  const url = `${base}/api/score/${slug}`;
  let res;
  try {
    res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'defiscoring-refresh/1' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    console.error(`  ! Network error for ${slug}: ${e.message}`);
    return null;
  }
  const text = await res.text();
  if (!res.ok) {
    console.error(`  ! HTTP ${res.status} for ${slug}: ${text.slice(0, 200)}`);
    return null;
  }
  let payload;
  try { payload = JSON.parse(text); } catch (e) {
    console.error(`  ! Non-JSON for ${slug}: ${e.message}`);
    return null;
  }
  if (!payload.success) {
    console.error(`  ! Worker reported failure for ${slug}: ${payload.error}`);
    return null;
  }
  return payload;
}

async function main() {
  const base = (process.env.WORKER_BASE_URL || 'https://defiscoring.com').replace(/\/+$/, '');
  const timeoutMs = Number(process.env.REQUEST_TIMEOUT || '20') * 1000;
  const protocols = loadProtocols();
  console.log(`Refreshing scores for ${protocols.length} protocols via ${base}`);
  const rows = [];
  const failures = [];
  for (const p of protocols) {
    const slug = p.slug;
    if (!slug) continue;
    const name = p.name || slug;
    const category = p.category || 'other';
    console.log(`  · ${slug}`);
    const payload = await fetchScore(base, slug, timeoutMs);
    if (payload == null) {
      failures.push(slug);
      rows.push(placeholder(slug, name, category)); // keep the YAML complete; UI can show "n/a"
      continue;
    }
    rows.push(toRecord(slug, name, category, payload));
    await new Promise((r) => setTimeout(r, 400)); // be polite with the Worker's KV cache and DeFiLlama upstream
  }
  const generatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00');
  fs.mkdirSync(path.dirname(SCORES_FILE), { recursive: true });
  fs.writeFileSync(SCORES_FILE, render({ generatedAt, worker: base, rows, failures }));
  console.log(`Wrote ${path.relative(ROOT, SCORES_FILE)} (${rows.length} rows, ${failures.length} failures)`);
  // A partial refresh is better than none; exit non-zero only if everything failed.
  return failures.length && failures.length === rows.length ? 2 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (e) => { console.error(e.message); process.exit(1); });
}
