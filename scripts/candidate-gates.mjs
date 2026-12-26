#!/usr/bin/env node
// Candidate-specific gate artifact (#246) for S02 (evidence) and S03 (CI
// placement). Runs the in-repo gate producers (test/release-candidates.mjs)
// and the outage suite (test/causal-outage.mjs) at the checked-out commit, stamps the bundle with that commit, the time the
// evidence was collected and where its flags came from, and evaluates it with
// candidateArtifact(): fail-closed, see scripts/release-gates.mjs.
//
//   node scripts/candidate-gates.mjs [--out file.json]
//
// Offline and deterministic apart from the clock: no network, no credentials.
// Exit 0 only when the artifact's result is pass. A dirty working tree is
// recorded (tree_clean: false) and blocks, because the evidence would not be
// from the named commit.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCandidates } from "../test/release-candidates.mjs";
import { candidateArtifact } from "./release-gates.mjs";
import { runOutageSuite, addOutageSuite } from "./outage-evidence.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
const sha = git("rev-parse", "HEAD");
const clean = git("status", "--porcelain", "--untracked-files=no") === "";
const nowIso = new Date().toISOString();

const { bundle, producers } = await runCandidates({ roots: () => ({ sha, dir: root }) });
bundle.candidate = { sha, label: "in-repo producers at HEAD", tree_clean: clean };
// The outage suite follows a provider failure through the real handlers and exports (#124, #250).
const outage = addOutageSuite(bundle, runOutageSuite(root));
producers.push(outage);
// The producers set these flags; they are declared, not defaulted.
bundle.flags_source = "test/release-candidates.mjs runCandidates (features in test/fixtures/release-candidates/required.json); risk_snapshots, top25_ranking and research_views are off on main";
for (const g of Object.values(bundle.gates)) if (g && typeof g === "object") g.collected_at = nowIso;
const art = candidateArtifact(bundle, { now: nowIso, commit: sha });
if (!clean) { art.blocking.push("candidate"); art.notes.push("working tree differs from HEAD; evidence is not from the named commit"); art.result = "fail"; }
if (outage.status !== "ran") { art.blocking.push("no_fabrication"); art.notes.push(`${outage.key}: ${outage.reason}`); art.blocking = [...new Set(art.blocking)]; art.result = "fail"; }
art.producers = producers.map((p) => ({ key: p.key, status: p.status, cases: p.cases ?? 0 }));
const args = process.argv.slice(2);
const oi = args.indexOf("--out");
const text = JSON.stringify(art, null, 2) + "\n";
if (oi >= 0) writeFileSync(args[oi + 1], text); else process.stdout.write(text);
process.exitCode = art.result === "pass" ? 0 : 1;
