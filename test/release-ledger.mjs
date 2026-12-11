// Release ledger, rollback target and publisher identification (#133, slice 2).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildLedger, identifyPublisher, readRecords, summaryMarkdown } from "../scripts/release-ledger.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40), D = "d".repeat(40), X = "e".repeat(40);
// Records in the shape scripts/release-record.mjs (#132) writes.
const rec = (commit, end_state, { id, attempt = 1, at, vid = `${commit.slice(0, 8)}-0000-0000-0000-000000000000`, verifyOnly = false, failing = [] } = {}) => ({
  schema: 1, commit, end_state, generated_at: at,
  run: { id: String(id), attempt, event: verifyOnly ? "workflow_dispatch" : "push", verify_only: verifyOnly },
  upload: verifyOnly ? { outcome: "not-run (verify-only dispatch)" } : { outcome: end_state === "not-published" ? "failure" : "success", version_id: end_state === "not-published" ? null : vid, finished_at: at },
  verify: { checked_at: end_state === "not-published" ? null : at, failing_checks: failing },
});
const records = [
  rec(A, "published-verified", { id: 1, at: "2026-12-01T10:00:00Z" }),
  rec(B, "published-unverified", { id: 2, at: "2026-12-02T10:00:00Z", failing: ["site-release"] }),
  rec(C, "not-published", { id: 3, at: "2026-12-03T10:00:00Z" }),
  rec(D, "published-unverified", { id: 4, at: "2026-12-04T10:00:00Z", failing: ["site-release"] }),
];

let L = buildLedger(records);
check("ledger: every published-* run, oldest first; not-published runs excluded",
  JSON.stringify(L.entries.map((e) => e.commit)) === JSON.stringify([A, B, D]), L.entries.map((e) => e.commit));
check("ledger: entry fields (commit, version id, publisher, end state, verified-at)",
  L.entries[0].version_id && L.entries[0].publisher === "github-actions" && L.entries[0].verified_at && L.entries[1].verified_at === null, L.entries);
check("rollback target: last published-verified entry, not the latest", L.rollback_target.commit === A, L.rollback_target);
check("current Actions release: newest published entry", L.current.commit === D);

// A later attempt of run 4 (verify re-run) replaces its earlier record.
L = buildLedger([...records, rec(D, "verify-rerun-passed", { id: 4, attempt: 2, at: "2026-12-04T10:30:00Z" })]);
check("a verify re-run of the same run replaces it, and becomes the rollback target",
  L.entries.length === 3 && L.current.end_state === "verify-rerun-passed" && L.rollback_target.commit === D, L);

// A verify-only dispatch publishes nothing: it updates the commit's entry.
L = buildLedger([...records, rec(B, "verify-rerun-passed", { id: 5, at: "2026-12-05T10:00:00Z", verifyOnly: true })]);
check("a verify-only dispatch adds no entry; it marks that commit's latest entry verified",
  L.entries.length === 3 && L.entries[1].end_state === "verify-rerun-passed" && L.entries[1].verified_at === "2026-12-05T10:00:00Z", L.entries);
check("…and the rollback target follows (B is now the last verified)", L.rollback_target.commit === B, L.rollback_target);

check("empty or foreign JSON is ignored", buildLedger([null, {}, { schema: 2, commit: A, end_state: "published-verified" }]).entries.length === 0);

// ---- who is serving ----
L = buildLedger(records);
const att = (state, w, s) => ({ state, worker: w ? { sha: w } : { unknown: "release null" }, site: s ? { sha: s } : { unknown: "HTML fallback" } });
let who = identifyPublisher(L, att("match", D, D));
check("publisher: production on the latest Actions release", who.publisher === "github-actions" && /latest Actions release/.test(who.reason), who);
who = identifyPublisher(L, att("behind", A, A));
check("publisher: an older Actions release is named, with the latest for comparison", who.publisher === "github-actions" && who.run_id === "1" && who.reason.includes(D.slice(0, 12)), who);
who = identifyPublisher(L, att("ahead/unknown-commit", X, X));
check("publisher: a commit never published by the workflow is unidentified", who.publisher === "unidentified" && who.reason.includes(X.slice(0, 12)), who);
who = identifyPublisher(L, att("unknown-release", null, null));
check("publisher: no stamp and no release → unidentified (outside the deploy workflow)", who.publisher === "unidentified", who);
who = identifyPublisher(L, att("unknown-release", D, null));
check("publisher: a missing static stamp is not filled in from the Worker's (#133, #346)",
  who.publisher === "unidentified" && /site reports no commit/.test(who.reason) && who.components.worker.published_by_actions, who);
who = identifyPublisher(L, att("unknown-release", null, D));
check("publisher: Worker with release: null is not identified by the site's stamp", who.publisher === "unidentified" && /worker reports no commit/.test(who.reason), who);
who = identifyPublisher(L, att("mixed", D, A));
check("publisher: mixed, both components published by Actions → github-actions, naming the site's run",
  who.publisher === "github-actions" && who.components.site.commit === A && /site is on/.test(who.reason), who);
who = identifyPublisher(L, att("mixed", D, X));
check("publisher: mixed with one component never published by Actions → unidentified, naming it",
  who.publisher === "unidentified" && /site's/.test(who.reason) && who.commit === X, who);
who = identifyPublisher(L, { state: "unreachable", worker: { unreachable: "x" }, site: { unreachable: "x" } });
check("publisher: unreachable is not a publisher finding", who.publisher === "unknown", who);
who = identifyPublisher(L, att("match", D.slice(0, 7), D));
check("publisher: short commit ids match", who.publisher === "github-actions", who);

// ---- summary ----
const md = summaryMarkdown(L, identifyPublisher(L, att("ahead/unknown-commit", X, X)));
check("summary: rollback target, latest release and serving publisher", md.includes(A.slice(0, 12)) && md.includes(D.slice(0, 12)) && /publisher \*\*unidentified\*\*/.test(md), md);
check("summary: empty ledger says when records start", /No release records yet/.test(summaryMarkdown(buildLedger([]), null)));

// ---- CLI over a directory of downloaded artifacts ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-"));
try {
  records.forEach((r, i) => { fs.mkdirSync(path.join(tmp, `run-${i}`)); fs.writeFileSync(path.join(tmp, `run-${i}`, "release-record.json"), JSON.stringify(r)); });
  fs.writeFileSync(path.join(tmp, "attestation.json"), JSON.stringify(att("behind", A, A)));
  check("readRecords: nested artifact directories", readRecords(tmp).filter((r) => r.schema === 1 && r.end_state).length === 4);
  const out = path.join(os.tmpdir(), `ledger-out-${process.pid}.json`);
  const p = spawnSync(process.execPath, [path.join(root, "scripts/release-ledger.mjs"), "--dir", tmp, "--attestation", path.join(tmp, "attestation.json"), "--out", out],
    { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
  const j = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
  check("CLI: writes the ledger with rollback target and serving publisher",
    p.status === 0 && j?.rollback_target?.commit === A && j?.serving?.publisher === "github-actions", { status: p.status, err: p.stderr, j });
  fs.rmSync(out, { force: true });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- workflow ----
const wf = fs.readFileSync(path.join(root, ".github/workflows/attest.yml"), "utf8");
check("attest.yml: builds the ledger from deploy-run release-record artifacts", /release-ledger\.mjs/.test(wf) && /release-record/.test(wf));
check("attest.yml: still no secrets, and only read permissions", !/secrets\./.test(wf) && !/: write/.test(wf) && /actions: read/.test(wf));

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
