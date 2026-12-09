#!/usr/bin/env node
// Release ledger and rollback target (#133, slice 2).
//
//   node scripts/release-ledger.mjs --dir <records> [--attestation attestation.json] [--out ledger.json]
//
// <records> holds the `release-record.json` artifacts of past deploy runs
// (one per sub-directory or file; scripts/release-record.mjs from #132 writes
// them). The ledger is the append-only list of every run that published —
// commit, Worker version id, publisher, end state, verified-at — newest last.
// The rollback target is the newest `published-verified` / `verify-rerun-passed`
// entry; the current Actions release is the newest published one.
//
// With an attestation (scripts/attest.mjs), the ledger also answers "who
// published what production is serving?": an Actions run in the ledger, or
// `unidentified` — a publisher outside this repository's deploy workflow.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PUBLISHED = new Set(["published-verified", "published-unverified", "verify-rerun-passed"]);
const VERIFIED = new Set(["published-verified", "verify-rerun-passed"]);

export function buildLedger(records) {
  // A run can leave several records (re-runs of verify); keep its latest attempt.
  const byRun = new Map();
  for (const r of records) {
    if (!r || r.schema !== 1 || !r.commit || !r.end_state) continue;
    const key = r.run?.id ?? `${r.commit}:${r.generated_at}`;
    const prev = byRun.get(key);
    if (!prev || (r.run?.attempt ?? 0) > (prev.run?.attempt ?? 0) || String(r.generated_at) > String(prev.generated_at)) byRun.set(key, r);
  }
  const runs = [...byRun.values()].sort((a, b) => String(a.generated_at).localeCompare(String(b.generated_at)));
  // A verify-only dispatch publishes nothing; it re-verifies the latest upload
  // of that commit, so it updates that entry rather than adding one.
  const entries = [];
  for (const r of runs) {
    const verified = VERIFIED.has(r.end_state);
    if (r.run?.verify_only) {
      const target = [...entries].reverse().find((e) => e.commit === r.commit);
      if (target && verified) { target.end_state = "verify-rerun-passed"; target.verified_at = r.verify?.checked_at ?? r.generated_at; }
      continue;
    }
    if (!PUBLISHED.has(r.end_state)) continue;
    entries.push({
      commit: r.commit,
      version_id: r.upload?.version_id ?? null,
      publisher: "github-actions",
      run_id: r.run?.id ?? null,
      end_state: r.end_state,
      published_at: r.upload?.finished_at ?? r.generated_at,
      verified_at: verified ? r.verify?.checked_at ?? r.generated_at : null,
      failing_checks: r.verify?.failing_checks ?? [],
    });
  }
  const current = entries[entries.length - 1] ?? null;
  const rollback = [...entries].reverse().find((e) => VERIFIED.has(e.end_state)) ?? null;
  return { schema: 1, entries, current, rollback_target: rollback };
}

// Which publisher put production's commit there, per the ledger.
export function identifyPublisher(ledger, attestation) {
  if (!attestation) return null;
  if (attestation.state === "unreachable") return { publisher: "unknown", reason: "production was unreachable; not a publisher finding" };
  const sha = attestation.worker?.sha ?? attestation.site?.sha ?? null;
  if (!sha) {
    return { publisher: "unidentified", reason: `production reports no commit (${attestation.state}); a build without the release stamp — not this repository's deploy workflow` };
  }
  const match = [...ledger.entries].reverse().find((e) => e.commit.startsWith(sha) || sha.startsWith(e.commit));
  if (!match) {
    return { publisher: "unidentified", commit: sha, reason: `${sha.slice(0, 12)} was never published by the deploy workflow` };
  }
  const isCurrent = ledger.current && match === ledger.current;
  return {
    publisher: "github-actions", commit: sha, run_id: match.run_id, end_state: match.end_state,
    reason: isCurrent ? "the latest Actions release" : `an older Actions release (run ${match.run_id}); the latest is ${ledger.current.commit.slice(0, 12)}`,
  };
}

export function readRecords(dir) {
  const out = [];
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".json")) { try { out.push(JSON.parse(fs.readFileSync(p, "utf8"))); } catch { /* not a record */ } }
    }
  };
  walk(dir);
  return out;
}

export function summaryMarkdown(ledger, who) {
  const short = (x) => (x ? `\`${String(x).slice(0, 12)}\`` : "—");
  const lines = ["### Release ledger (deploy workflow)", ""];
  if (who) lines.push(`**Serving:** ${who.commit ? short(who.commit) : "unknown commit"}, publisher **${who.publisher}**: ${who.reason}.`, "");
  lines.push(`**Rollback target** (last verified): ${short(ledger.rollback_target?.commit)}${ledger.rollback_target?.version_id ? ` · version \`${ledger.rollback_target.version_id}\`` : ""}`,
    `**Latest Actions release:** ${short(ledger.current?.commit)} (${ledger.current?.end_state ?? "none recorded"})`, "",
    "| Commit | Version | End state | Published | Verified |", "|---|---|---|---|---|",
    ...[...ledger.entries].reverse().slice(0, 10).map((e) =>
      `| ${short(e.commit)} | ${e.version_id ? `\`${e.version_id.slice(0, 8)}\`` : "—"} | ${e.end_state} | ${e.published_at ?? "—"} | ${e.verified_at ?? "—"} |`),
    "");
  if (!ledger.entries.length) lines.push("_No release records yet: they start with the first deploy after #132._", "");
  return lines.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (k) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : null; };
  const ledger = buildLedger(readRecords(arg("--dir") || "."));
  let attestation = null;
  try { attestation = arg("--attestation") ? JSON.parse(fs.readFileSync(arg("--attestation"), "utf8")) : null; } catch { /* none */ }
  const who = identifyPublisher(ledger, attestation);
  const out = { ...ledger, serving: who };
  if (arg("--out")) fs.writeFileSync(arg("--out"), JSON.stringify(out, null, 2) + "\n");
  const md = summaryMarkdown(ledger, who);
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  if (who?.publisher === "unidentified") console.log(`::error::production is served by an unidentified publisher: ${who.reason}`);
}
