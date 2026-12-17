#!/usr/bin/env node
// Processor host drift check (#541).
//
// Every host named in worker/ code and every host in the Content-Security-
// Policy must map to a row of docs/trust/processors.json (its `hosts`) or to
// an entry of its `not_processors` list (with a reason). A host listed in the
// file that the code and CSP no longer name is reported as stale, so the
// processor list cannot silently drift from what the site calls.
//
//   node scripts/trust-hosts.mjs            # report; exit 1 on drift
//   node scripts/trust-hosts.mjs --json
//
// The check reads code only; it calls nothing. It does not decide whether a
// provider is a processor in law; that is the owner's attestation per row.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Literal hosts in source text: scheme://host. Template hosts such as
// `https://${x}.g.alchemy.com` are caught by their fixed suffix.
export function hostsInText(text) {
  const out = new Set();
  for (const m of text.matchAll(/https?:\/\/([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.[a-zA-Z]{2,})/g)) out.add(m[1].toLowerCase());
  for (const m of text.matchAll(/https?:\/\/\$\{[^}]+\}((?:\.[a-zA-Z0-9-]+)+\.[a-zA-Z]{2,})/g)) out.add("*" + m[1].toLowerCase());
  return out;
}

export function hostsInCsp(csp) {
  const out = new Set();
  for (const m of String(csp).matchAll(/https:\/\/([a-z0-9.*-]+)/gi)) out.add(m[1].toLowerCase());
  return out;
}

function covers(pattern, host) {
  if (pattern === host) return true;
  if (pattern.startsWith("*.") && host.startsWith("*.")) return pattern === host;
  return pattern.startsWith("*.") && host.endsWith(pattern.slice(1));
}

// doc: parsed processors.json. found: Map host → [where...].
export function drift(doc, found) {
  const listed = [];
  for (const r of doc.processors || []) for (const h of r.hosts || []) listed.push({ host: h, owner: r.name });
  for (const n of doc.not_processors || []) for (const h of n.hosts || []) listed.push({ host: h, owner: "not a processor: " + n.reason });
  const problems = [];
  const rowsWithoutHosts = (doc.processors || []).filter((r) => !Array.isArray(r.hosts)).map((r) => r.name);
  for (const n of rowsWithoutHosts) problems.push({ kind: "row-without-hosts", row: n });
  for (const n of doc.not_processors || []) if (!n.reason) problems.push({ kind: "not-processor-without-reason", hosts: n.hosts });
  const unlisted = [];
  for (const [h, where] of found) if (!listed.some((l) => covers(l.host, h))) unlisted.push({ host: h, where });
  for (const u of unlisted) problems.push({ kind: "unlisted", host: u.host, where: u.where });
  const stale = listed.filter((l) => ![...found.keys()].some((h) => covers(l.host, h)));
  for (const s of stale) problems.push({ kind: "stale", host: s.host, row: s.owner });
  const seen = new Map();
  for (const l of listed) {
    if (seen.has(l.host)) problems.push({ kind: "duplicate", host: l.host, rows: [seen.get(l.host), l.owner] });
    else seen.set(l.host, l.owner);
  }
  return { ok: problems.length === 0, problems, listed: listed.length, found: found.size };
}

function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(m?js)$/.test(f)) out.push(p);
  }
  return out;
}

export async function scan(root = ROOT) {
  const found = new Map();
  const add = (h, where) => { if (!found.has(h)) found.set(h, []); if (!found.get(h).includes(where)) found.get(h).push(where); };
  for (const f of walk(path.join(root, "worker"))) {
    const rel = path.relative(root, f);
    for (const h of hostsInText(readFileSync(f, "utf8"))) add(h, rel);
  }
  const { CSP } = await import(pathToFileURL(path.join(root, "worker/lib/edge-headers.js")).href);
  for (const h of hostsInCsp(CSP)) add(h, "CSP");
  return found;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const doc = JSON.parse(readFileSync(path.join(ROOT, "docs/trust/processors.json"), "utf8"));
  const r = drift(doc, await scan());
  if (process.argv.includes("--json")) console.log(JSON.stringify(r, null, 2));
  else {
    console.log(`processor hosts: ${r.found} found in worker/ and the CSP, ${r.listed} listed`);
    for (const p of r.problems) console.log("  " + p.kind + "  " + (p.host || p.row || "") + (p.where ? "  (" + p.where.join(", ") + ")" : "") + (p.row && p.host ? "  [" + p.row + "]" : ""));
    console.log(r.ok ? "OK" : "DRIFT");
  }
  process.exit(r.ok ? 0 : 1);
}
