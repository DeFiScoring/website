#!/usr/bin/env node
// Settle verdict (#548): what a +5 / +30 minute settle check means for the
// deploy run that triggered it.
//
//   node scripts/settle-verdict.mjs --upload <conclusion> --released <sha>
//        [--attestation attestation.json] [--repo owner/name] [--run <id>]
//        [--json out.json]
//
// The settle job in .github/workflows/attest.yml runs after every completed
// "Deploy to Cloudflare" run on main. Two things made it raise false alarms
// (runs 49933340008 and 49934699705, 16 Dec 2026, +5 min: "production release
// is behind"):
//   - a deploy run whose `upload` job was skipped (main had moved on: the
//     candidate was superseded) still completes as `success`. It published
//     nothing, so there is nothing to settle;
//   - production was compared with main's head at +5 min. When main has moved
//     on and the next deploy is still running, production rightly still
//     serves the commit this run released, which reads as `behind`.
// A settle check asks one question: was the release this run published
// replaced by anything other than a later Actions release?
//
//   not-published  the run's upload did not succeed: nothing to settle (ok)
//   settled        production serves the commit this run released (ok)
//   superseded     production serves a later commit on main, so a later
//                  release replaced it (ok; that release settles itself)
//   displaced      production serves an older commit, an unstamped build
//                  (unknown-release), a commit not on main, or mixed commits
//                  (exit 1)
//   unknown        production or GitHub did not answer; never reported as
//                  clean or as displaced (exit 0 with a warning, as
//                  scripts/attest.mjs does for `unreachable`)
//
// `settleVerdict` is pure: the commit relation is injected, so
// test/settle-verdict.mjs drives every case with fixtures. The CLI reads
// GitHub's compare API with GH_TOKEN (read-only).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VERDICTS = ["not-published", "settled", "superseded", "displaced", "unknown"];
const SHA_RE = /^[0-9a-f]{40}$/i;

// relation(base, head) → "identical" | "ahead" (head is a descendant of base)
//                      | "behind" (head is an ancestor of base) | "diverged"
//                      | "error" (could not ask)
export async function settleVerdict({ upload, released, attestation, relation, run = null }) {
  const out = (verdict, reason, extra = {}) => ({ schema: 1, verdict, ok: verdict !== "displaced", reason,
    run, released: released ?? null, upload: upload ?? null, production: extra.production ?? null,
    attestation_state: attestation?.state ?? null, observation: attestation?.observation ?? null });
  if (upload !== "success") {
    return out("not-published", `deploy run${run ? ` ${run}` : ""} published nothing (upload: ${upload || "not run"}); nothing to settle`);
  }
  if (!SHA_RE.test(String(released ?? ""))) throw new TypeError(`--released ${JSON.stringify(released)} is not a full commit id`);
  const rel = String(released).toLowerCase();
  if (!attestation || typeof attestation !== "object" || !attestation.state) {
    return out("unknown", "no attestation was written: production was not observed");
  }
  const a = attestation;
  const prod = (a.worker?.sha ?? a.site?.sha ?? null)?.toLowerCase() ?? null;
  switch (a.state) {
    case "unreachable":
      return out("unknown", `production did not answer: ${a.reason ?? "unreachable"}`, { production: prod });
    case "unknown-release":
      return out("displaced", `production serves a build with no release stamp (${a.reason}); the release of ${rel.slice(0, 12)} was replaced by an unidentified publisher`, { production: null });
    case "mixed":
    case "ahead/unknown-commit":
      return out("displaced", `production is ${a.state}: ${a.reason}`, { production: prod });
    case "match":
    case "behind": {
      if (!prod) return out("unknown", `attestation state ${a.state} names no commit`);
      if (prod === rel) return out("settled", `production serves ${rel.slice(0, 12)}, the commit this run released${a.state === "behind" ? " (main has moved on since; the next release settles itself)" : ""}`, { production: prod });
      const r = await relation(rel, prod);
      if (r === "ahead") return out("superseded", `production serves ${prod.slice(0, 12)}, a later commit on main than ${rel.slice(0, 12)}: a later release replaced this one`, { production: prod });
      if (r === "identical") return out("settled", `production serves ${prod.slice(0, 12)}, the same tree as ${rel.slice(0, 12)}`, { production: prod });
      if (r === "behind") return out("displaced", `production serves ${prod.slice(0, 12)}, older than ${rel.slice(0, 12)} which this run released: the release was replaced by an older version`, { production: prod });
      if (r === "diverged") return out("displaced", `production serves ${prod.slice(0, 12)}, which is not a descendant of ${rel.slice(0, 12)}`, { production: prod });
      return out("unknown", `could not place ${prod.slice(0, 12)} relative to ${rel.slice(0, 12)} (GitHub compare API did not answer)`, { production: prod });
    }
    default:
      return out("unknown", `unrecognised attestation state ${JSON.stringify(a.state)}`, { production: prod });
  }
}

// GitHub compare base...head: "ahead" means head has commits base lacks.
export function githubCompare({ repo, token, fetchImpl = fetch }) {
  return async (base, head) => {
    try {
      const res = await fetchImpl(`https://api.github.com/repos/${repo}/compare/${base}...${head}`, {
        headers: { accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return "error";
      const j = await res.json();
      return ["identical", "ahead", "behind", "diverged"].includes(j.status) ? j.status : "error";
    } catch { return "error"; }
  };
}

export const exitCodeFor = (v) => (v.verdict === "displaced" ? 1 : 0);

export function summaryMarkdown(v) {
  const icon = { "not-published": "⚪", settled: "✅", superseded: "✅", displaced: "❌", unknown: "⚪" }[v.verdict];
  return [`## ${icon} Settle check${v.observation?.label ? ` (${v.observation.label})` : ""}: \`${v.verdict}\``, "", v.reason, ""].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (k, d = null) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] ?? "" : d; };
  const usage = "usage: settle-verdict.mjs --upload <conclusion> --released <sha> [--attestation <file>] [--repo <owner/name>] [--run <id>] [--json <file>]";
  if (arg("--upload") == null) { console.error(usage); process.exit(2); }
  let attestation = null;
  const file = arg("--attestation");
  if (file && fs.existsSync(file)) {
    try { attestation = JSON.parse(fs.readFileSync(file, "utf8")); } catch { attestation = null; }
  }
  let v;
  try {
    v = await settleVerdict({ upload: arg("--upload"), released: arg("--released"), attestation, run: arg("--run"),
      relation: githubCompare({ repo: arg("--repo", ""), token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN }) });
  } catch (e) { console.error(`${e.message}\n${usage}`); process.exit(2); }
  const md = summaryMarkdown(v);
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  if (arg("--json")) fs.writeFileSync(arg("--json"), JSON.stringify(v, null, 2) + "\n");
  if (v.verdict === "displaced") console.log(`::error::release displaced: ${v.reason}`);
  else if (v.verdict === "unknown") console.log(`::warning::settle check unknown: ${v.reason}`);
  else console.log(`::notice::settle check ${v.verdict}: ${v.reason}`);
  process.exit(exitCodeFor(v));
}
