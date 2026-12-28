#!/usr/bin/env node
/* The local commands as one chain, with nothing staged by hand: a CI artifact
 * is collected, a passage of its commit is proposed on that evidence, people
 * decide, a release is signed and synced, the workspace is backed up and
 * restored, and a withdrawal reaches the client (INT-011 #1079, INT-024 #1092,
 * INT-025 #1093, INT-027 #1095, INT-028 #1096, INT-029 #1097).
 * Only the GitHub API is a stand-in. Synthetic people, throw-away keys, no network.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { main as collect } from "../tools/intel/local/collect.mjs";
import { main as backup } from "../tools/intel/local/backup.mjs";
import { sweepBucket } from "../tools/intel/lib/upkeep.mjs";
import { d1Manifest } from "../tools/intel/lib/d1-stores.mjs";
import { DAY, dir, makeSystem, reporter } from "./lib/intel-local-system.mjs";
import { REPO, TOKEN, github, records } from "./lib/intel-github.mjs";

const { check, done } = reporter();
const s = await makeSystem({ collected: false });
const rows = (sql, w = s.at.workspace, f = "intel.sqlite") => { const d = new DatabaseSync(path.join(w, f)); try { return d.prepare(sql).all().map((r) => ({ ...r })); } finally { d.close(); } };
const place = ["--repository", REPO, "--commit", s.first, "--path", "src/rates.js", "--lines", "2-4", "--kind", "repair-pattern"];
const propose = () => s.passages(["propose", ...s.source, ...place, ...s.store, "--submitter", "author-1"]);
const collected = async (head) => {
  const gh = github([{ id: 7001, head_sha: head, created: s.now() - 5 * 3600e3, artifacts: [{ name: "ci-intel-1", attempt: 1, text: records({ run_id: 7001, commit: head }) }] }]);
  const log = console.log; console.log = () => {};
  try { return await collect(["--repo", REPO, "--run", "7001", "--artifact", "ci-intel-{attempt}", "--workspace", s.at.workspace], { fetchImpl: gh.fetchImpl, clock: s.now, sleep: async () => {}, env: { GH_TOKEN: TOKEN } }); } finally { console.log = log; }
};

check("before anything is collected, the passage has no evidence and is refused", (await propose()).report.error === "no-evidence");
const got = await collected(s.first), [artifact] = got.report.artifacts ?? [];
check("the collector stages the artifact of that commit", got.code === 0 && artifact.state === "staged", got);
const p = await propose();
check("the passage now cites exactly that artifact", p.code === 0 && p.report.evidence.length === 1 && p.report.evidence[0].digest.slice(7) === rows("SELECT artifact_digest FROM ei_evidence")[0].artifact_digest, p);

const item_id = p.report.item_id;
await s.license(p.report.record_id);
check("the submitter cannot decide", (await s.decide("author-1", { command: "open_review", item_id })).reason === "self-approval");
await s.decide("eng-1", { command: "open_review", item_id });
check("an approval on an invented artifact is refused", (await s.approve(p.report, "eng-1", { evidence: [{ kind: "ci-artifact", digest: "sha256:" + "f".repeat(64) }] })).reason === "evidence-not-collected" && rows("SELECT state FROM ei_evidence")[0].state === "staged");
const approved = await s.approve(p.report);
check("on the collected one it is approved, and the evidence is admitted with it", approved.ok && rows("SELECT state FROM ei_evidence")[0].state === "admitted", approved);

const r1 = await s.publish(), c = s.client(), sy = await c.sync(), x = await c.context("blend rest");
check("released, synced and cited", r1.code === 0 && sy.report.outcome === "activated" && x.report.citations?.[0]?.commit === s.first && x.text.includes("const rest"), { r1, sy, x });

// 15 days on, retention looks at the quarantined source.
{
  const { openWorkspace } = await import("../tools/intel/local/workspace.mjs"), ws = openWorkspace(s.at.workspace, { now: s.now });
  const at = Math.max(s.now(), Date.now()) + 15 * DAY, before = rows("SELECT key FROM objects WHERE key LIKE 'quarantine/%'", undefined, "quarantine.r2.sqlite").length;
  const swept = await sweepBucket({ db: ws.db, bucket: ws.buckets.quarantine, queue: { send: async () => {} }, manifest: d1Manifest(ws.db), now: at, strandedAfterS: 3600 });
  ws.close();
  check("the source of approved evidence is kept past its retention time", before > 0 && swept?.removed === 0 && rows("SELECT key FROM objects WHERE key LIKE 'quarantine/%'", undefined, "quarantine.r2.sqlite").length === before, { before, swept });
}

const bundle = dir("bundle"), w2 = dir("restored");
const made = await backup(["create", "--workspace", s.at.workspace, "--out", bundle]);
const back = await backup(["restore", "--from", bundle, "--pin", made.report.manifest_sha256, "--workspace", w2]);
const logOf = (w) => JSON.stringify(rows("SELECT stream, seq, hash FROM ei_event_log ORDER BY stream, seq", w));
check("backed up and restored: the same decisions, the same evidence, bound to the recorded heads", made.code === 0 && back.code === 0 && logOf(w2) === logOf(s.at.workspace) && rows("SELECT state FROM ei_evidence", w2)[0].state === "admitted"
  && (await s.passages(["verify", ...s.source, "--workspace", w2, "--heads", s.at.heads])).report.status === "current", { made, back });

const out = await s.withdraw(["--record", p.report.record_id, "--reason", "incorrect"]);
const after = await c.sync(), y = await c.context("blend rest");
check("withdrawn: the client no longer finds it", out.code === 0 && after.report.serving !== undefined && (y.report.citations ?? []).length === 0 && !(y.text ?? "").includes("const rest"), { out, after, y });
check("the record of the decision and its evidence stays", rows("SELECT state FROM ei_evidence")[0].state === "admitted" && (await s.knowledge(async (k) => (await k.load()).adm.items.get(item_id).evidence.length)) === 1);
check("the workspace holds no token", !["intel.sqlite", "quarantine.r2.sqlite", "evidence.r2.sqlite"].some((f) => fs.readFileSync(path.join(s.at.workspace, f)).includes(TOKEN)));
done();
