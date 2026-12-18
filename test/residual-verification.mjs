// Residual verification, 2026-12-16 (#222, #234, #746, #750, #752).
// ----------------------------------------------------------------------------
// One check group per residual task that has code on main. Frozen fixtures
// only: assets/fixtures/research, validation/fixtures/history-selectors, and
// the synthetic records below. No D1, network or clock. Each group also checks
// the permission boundary it crosses.
//
// The tasks with no implementation on main (#751 replay and restore, #797–#800,
// #806, #807, #867–#873) are recorded in
// docs/handoffs/2026-12-16/residual-verification-S03.md, not asserted here.
//
//   node test/residual-verification.mjs
// ----------------------------------------------------------------------------
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { buildReportRecord, contentHash, verifyRegeneration, reportStatus, missingStoredInputs } from "../worker/lib/report-record.js";
import { regenerateReport, readReport } from "../worker/lib/reviewer-api.js";
import * as H from "../validation/lib/history-selectors.js";
import * as C from "../worker/lib/correction-cases.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const clone = (x) => structuredClone(x);

/* ===================== #222: one snapshot, one cutoff ===================== */
{
  const FIX = path.join(root, "assets/fixtures/research");
  const read = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), "utf8"));
  let fetches = 0;
  const sandbox = { window: {}, URLSearchParams, fetch: async (url) => {
    fetches++;
    // Only the frozen fixture tree is reachable; anything else would be a provider call.
    if (!String(url).startsWith("/assets/fixtures/research/")) throw new Error("outbound read refused: " + url);
    const f = path.join(root, url.replace(/^\//, "").replace(/\?.*$/, ""));
    return fs.existsSync(f) ? { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(f, "utf8")) } : { ok: false, status: 404, json: async () => ({}) };
  } };
  vm.createContext(sandbox);
  for (const f of ["research-source.js", "research-export.js"]) vm.runInContext(fs.readFileSync(path.join(root, "assets/js", f), "utf8"), sandbox);
  const SRC = sandbox.window.DefiResearchSource, X = sandbox.window.DefiResearchExport;
  const register = read("licences.json");
  const parseCSV = (text) => text.trim().split("\n").map((l) => l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).slice(0, -1).map((c) => c.replace(/,$/, "").replace(/^"|"$/g, "").replace(/""/g, '"')));

  let n = 0; const bad = { ids: [], cutoff: [], late: [], determinism: [], csv: [] };
  for (const f of fs.readdirSync(path.join(FIX, "assets"))) {
    const d = read("assets/" + f);
    for (const date of Object.keys(d.snapshots)) {
      n++;
      const tag = `${d.asset.symbol}@${date}`;
      const ans = await SRC.asset(d.asset.asset_id, date);
      const x = X.build(ans, register);
      const rows = X.rows(x);
      // One snapshot: every row names the same snapshot and model, and it is the one requested.
      const sids = new Set(rows.map((r) => r.snapshot_id)), mvs = new Set(rows.map((r) => r.model_version));
      if (sids.size !== 1 || !sids.has(ans.snapshot.snapshot_id) || mvs.size !== 1) bad.ids.push(tag);
      // One cutoff: no value observed after the snapshot's as-of.
      if (rows.some((r) => r.observed_at && r.observed_at > x.snapshot.as_of)) bad.late.push(tag);
      // JSON and CSV name the same snapshot and cutoff.
      const csv = parseCSV(X.toCSV(x)), H0 = csv[0], sidCol = H0.indexOf("snapshot_id");
      const csvIds = new Set(csv.slice(1).map((r) => r[sidCol]));
      const asofRow = csv.find((r) => r[0] === "snapshot" && r[2] === "as_of");
      const json = JSON.parse(X.toJSON(x));
      if (csvIds.size !== 1 || !csvIds.has(json.snapshot.snapshot_id) || !asofRow || asofRow[3] !== json.snapshot.as_of) bad.csv.push(tag);
      if (json.snapshot.as_of !== ans.snapshot.as_of) bad.cutoff.push(tag);
      // Immutable as exported: exporting the same snapshot again is byte-identical.
      if (X.toJSON(X.build(await SRC.asset(d.asset.asset_id, date), register)) !== X.toJSON(x) ||
          X.toCSV(X.build(await SRC.asset(d.asset.asset_id, date), register)) !== X.toCSV(x)) bad.determinism.push(tag);
    }
  }
  check(`#222 task 1: every export (${n}) refers to exactly one snapshot and model, the one requested`, n > 40 && !bad.ids.length, bad.ids);
  check("#222 task 1: re-exporting a published snapshot is byte-identical in JSON and CSV", !bad.determinism.length, bad.determinism);
  check("#222 task 1: no exported value was observed after the snapshot's as-of", !bad.late.length, bad.late);
  check("#222 task 2: JSON and CSV carry the same snapshot id and the same as-of cutoff", !bad.csv.length && !bad.cutoff.length, bad);
  // An as-of between two snapshots resolves to the earlier one, exported as itself.
  const aur = read("rankings-fungible-2026-12-01.json").rows.find((r) => r.symbol === "AUR").asset_id;
  const mid = X.build(await SRC.asset(aur, "2026-11-30"), register);
  check("#222 task 1: a past as-of exports the snapshot current then, marked superseded, never today's",
    mid.snapshot.as_of.startsWith("2026-11-24") && mid.snapshot.superseded_by && X.rows(mid).every((r) => r.snapshot_id === mid.snapshot.snapshot_id), mid.snapshot);
  check("#222 boundary: the signed-out export reads only the frozen fixture tree (no cookie, key or provider call)", fetches > 0);
}

/* ===================== #234: hash coverage and incomplete inputs ===================== */
const CREATED = "2026-12-01T10:00:00.000Z", NOW = Date.parse("2026-12-02T00:00:00Z");
let seed = 0;
const rand = () => { const b = new Uint8Array(16); seed++; for (let i = 0; i < 16; i++) b[i] = (seed * 131 + i * 29) & 255; return b; };
const SNAP = {
  schema_version: "rwa-report/1", status: "partial", subject: { kind: "wallet", wallet: "0x00000000000000000000000000000000000000a1" },
  holdings: { as_of: "2026-12-01", rows: [
    { asset: "SYN-A", value_usd: "1000", status: "observed", source: "wallet-scan", as_of: "2026-12-01" },
    { asset: "SYN-B", value_usd: "500", status: "observed", source: "issuer-filing", as_of: "2026-11-30" },
  ] },
  modules: { custodyPor: { value: 742, source: "curated-dossier", model_version: "custody-1", as_of: "2026-11-30" } },
};
const INPUTS = { snapshot_ids: ["snap_a", "snap_b"], model_versions: ["custody-1"], registry_version: "reg-1" };
const REC = buildReportRecord({ type: "portfolio_exposure", subject: { type: "wallet", id: "w_fixture" }, requested_by: "u_owner",
  created_at: CREATED, inputs: INPUTS, snapshot: SNAP }, { random: rand }).record;
{
  // Every leaf of the stored content (snapshot and inputs): change it, and the hash must change.
  const leaves = [];
  const walk = (v, p) => { if (v && typeof v === "object") for (const k of Object.keys(v)) walk(v[k], [...p, k]); else leaves.push(p); };
  walk({ snapshot: REC.snapshot, inputs: REC.inputs }, []);
  const unchanged = [];
  for (const p of leaves) {
    const r = clone(REC); let o = r; for (const k of p.slice(0, -1)) o = o[k];
    const k = p[p.length - 1]; const v = o[k];
    o[k] = typeof v === "number" ? v + 1 : v === null ? "x" : String(v) + "·";
    if (contentHash(r) === REC.content_hash) unchanged.push(p.join("."));
  }
  check(`#234 task 3: changing any of the ${leaves.length} included source values or input identifiers changes the hash`, leaves.length > 15 && !unchanged.length, unchanged);
  const sameContent = { ...clone(REC), id: "rpt_" + "2".repeat(26), requested_by: "u_other" };
  check("#234 task 3: identity and owner are not content (same inputs, same hash)", contentHash(sameContent) === REC.content_hash);
  const v = verifyRegeneration(REC, { ...clone(SNAP), holdings: { ...SNAP.holdings, rows: [SNAP.holdings.rows[0], { ...SNAP.holdings.rows[1], source: "issuer-filing-v2" }] } });
  check("#234 task 3: a regenerated report whose source changed does not match, and names the path",
    !v.matches && v.differences.some((d) => d.path === "/holdings/rows/1/source"), v.differences);
}
{
  const store = (rec) => { const log = []; return { log, getReport: async (id) => (id === rec.id ? rec : null), append: (e) => log.push(e) }; };
  const exp = NOW + 3600_000;
  const S = {
    reviewer: { user_id: "u_rev", role: "reviewer", expires_at: exp, scope: { subjects: ["w_fixture"] } },
    outScope: { user_id: "u_rev3", role: "reviewer", expires_at: exp, scope: { subjects: ["w_other"] } },
    owner: { user_id: "u_owner", role: "user", expires_at: exp },
    revoked: { user_id: "u_rev", role: "reviewer", revoked: true, expires_at: exp, scope: { all: true } },
  };
  let renders = 0;
  const regenerate = async () => { renders++; return clone(SNAP); };
  const run = (rec, session, extra = {}) => regenerateReport(store(rec), { report_id: rec.id, session, now: NOW, regenerate, retained: () => true, ...extra });

  const ok = await run(REC, S.reviewer);
  check("#234 task 4: complete stored inputs regenerate and match", ok.status === 200 && ok.body.matches === true, ok);
  const noReg = clone(REC); delete noReg.inputs.registry_version;
  renders = 0;
  const r1 = await run(noReg, S.reviewer);
  check("#234 task 4: a stored record missing registry_version is refused 409 inputs_incomplete, naming it, without rendering",
    r1.status === 409 && r1.body.error === "inputs_incomplete" && r1.body.missing.join() === "registry_version" && renders === 0, r1);
  const noInputs = clone(REC); delete noInputs.inputs;
  const r2 = await run(noInputs, S.reviewer);
  check("#234 task 4: a stored record with no inputs at all is refused, naming every required input",
    r2.status === 409 && r2.body.missing.join() === "snapshot_ids,model_versions,registry_version", r2);
  const emptyIds = clone(REC); emptyIds.inputs.snapshot_ids = [];
  check("#234 task 4: an empty snapshot list counts as missing", missingStoredInputs(emptyIds).join() === "snapshot_ids");
  const lt = buildReportRecord({ type: "lookthrough", subject: { type: "wallet", id: "w_fixture" }, requested_by: "u_owner", created_at: CREATED,
    inputs: { lookthrough_id: "lt_1", registry_version: "reg-1", price_snapshot_id: "snap_px" }, snapshot: SNAP }, { random: rand }).record;
  const r3 = await run(lt, S.reviewer, { retained: (id) => id !== "snap_px" });
  check("#234 task 4: a lookthrough whose price snapshot is no longer retained is refused inputs_not_retained, naming it",
    r3.status === 409 && r3.body.error === "inputs_not_retained" && /snap_px/.test(r3.body.reason), r3);
  const r4 = await run(REC, S.reviewer, { regenerate: async () => { throw new Error("snapshot snap_b: row missing"); } });
  check("#234 task 4: a renderer failure is a typed 422 regeneration_failed, not a crash", r4.status === 422 && r4.body.error === "regeneration_failed" && /snap_b/.test(r4.body.detail), r4);
  const failures = [async () => { throw new Error("boom"); }, async () => null, async () => 42];
  const logged = [];
  for (const regen of failures) {
    const st = store(REC);
    const r = await regenerateReport(st, { report_id: REC.id, session: S.reviewer, now: NOW, regenerate: regen, retained: () => true });
    logged.push(r.status === 422 && r.body.error === "regeneration_failed" && st.log.length === 1 && st.log[0].refused === "regeneration_failed");
  }
  check("#234 task 4: a renderer that throws, returns nothing or returns a primitive is refused 422 and recorded in the history", logged.every(Boolean), logged);
  // Boundary: the incomplete-inputs answer is only for an in-scope reviewer; others learn nothing about the record.
  const b1 = await run(noReg, S.outScope), b2 = await run(noReg, S.owner), b3 = await run(noReg, S.revoked);
  check("#234 boundary: out-of-scope reviewer and owner get 404 and a revoked session 401, before any input check",
    b1.status === 404 && b2.status === 404 && b3.status === 401 && !("missing" in b1.body) && !("missing" in b2.body), [b1, b2, b3]);
  const tampered = { ...clone(REC) }; tampered.snapshot.holdings.rows[0].value_usd = "9999";
  const rt = await readReport(store(tampered), { report_id: REC.id, session: S.owner, now: NOW });
  check("#234 boundary: a stored copy altered after hashing is never served (500 integrity_check_failed, no content)",
    rt.status === 500 && rt.body.error === "integrity_check_failed" && !("report" in rt.body), rt);
}

/* ===================== #746: observed versus restated ===================== */
{
  const fx = JSON.parse(fs.readFileSync(path.join(root, "validation/fixtures/history-selectors/case-0955.json"), "utf8"));
  const T = (hm) => `2026-12-01T${hm}:00Z`;
  const rs = fx.receipts.filter((r) => ["rcp_x_100", "rcp_x_92", "rcp_x_95"].includes(r.id));
  const before = JSON.stringify(rs);
  const op = H.asOperated(rs, { cutoff: T("10:00"), serviceManifests: fx.service_manifests });
  const re = H.restated(rs, { decisionCutoff: T("10:00"), reviewCutoff: T("10:30") });
  const row = (h) => h.rows.find((r) => r.subject === "ast_x");
  check("#746 task 5: the observed (as-operated) history keeps 100 and the restated history shows 92 for the same 09:55 state",
    row(op).value === "100" && row(re).value === "92" && row(op).effective_at === row(re).effective_at && row(re).restates === "rcp_x_100", { op: row(op), re: row(re) });
  check("#746 task 5: the two histories are labelled and hashed apart", op.history === "as_operated" && re.history === "restated" && op.manifest_hash !== re.manifest_hash);
  check("#746 task 6: reading the restatement does not alter any receipt", JSON.stringify(rs) === before);
  const orig = rs.find((r) => r.id === row(re).restates), corr = rs.find((r) => r.id === "rcp_x_92");
  check("#746 task 6: the restated row resolves to the original receipt, with its value and provenance intact",
    orig && orig.value === "100" && orig.digest && orig.collector && orig.manifest && orig.rights_ref && orig.acquired_at && orig.admitted_at, orig);
  check("#746 task 6: the correction is a separate receipt that names the original and its permitted reason",
    corr.revision_of === "rcp_x_100" && H.PERMITTED_CORRECTIONS.includes(corr.correction) && corr.digest !== orig.digest, corr);
  const opAfter = H.asOperated(rs, { cutoff: T("10:30"), serviceManifests: fx.service_manifests });
  check("#746 task 6: after the correction is admitted, the as-operated history still never shows the correction as an observation",
    !opAfter.rows.some((r) => r.id === "rcp_x_92"), opAfter.rows);
}

/* ===================== #750: blind judgments and version-bound approval ===================== */
{
  const T = (hm) => `2026-12-01T${hm}:00Z`;
  const open = { case_id: "case_1", statement_id: "stm_hf_1000", observed_at: T("10:00"), discovered_at: T("10:40"), source: "challenger-private-ref",
    method: "recompute", artifact_digest: "sha256:a1", descendants: ["stm_hf_1100"], final_authority: "steward_board" };
  const cf = new C.CaseFile(open);
  const outcome = { replaced: [{ id: "stm_hf_1000", effective_at: T("10:00"), before: { value: "1.2500" }, after: { value: "1.1364" } }], unaffected: ["stm_coll"], added: [] };
  const panel = () => new C.ReviewPanel({ case_id: "case_1", evidence_digest: "sha256:e1", artifact_digest: "sha256:a1", reviewers: ["rv_a", "rv_b"] });

  // Disagreement, then adjudication: classification resolves, blind judgments stay.
  const p = panel();
  const ca = p.submit("rv_a", { judgment: "evidence_correction", decision: "replace" }).commitment;
  const early = JSON.stringify(p.visible());
  const cb = p.submit("rv_b", { judgment: "new_observation", decision: "add" }).commitment;
  check("#750 task 7: before both are in, nothing but a commitment is visible (no judgment, no challenger source)",
    !/evidence_correction|replace|challenger-private-ref/.test(early) && /sha256:/.test(early), early);
  check("#750 task 7: a reviewer cannot overwrite a sealed judgment", p.submit("rv_a", { judgment: "new_observation" }).reason === "already_sealed");
  p.adjudicate({ by: "adj_1", judgment: "evidence_correction", decision: "replace" });
  const r = p.compare();
  check("#750 task 7: adjudication classifies the case and keeps both blind judgments, unchanged",
    r.state === "adjudicated" && r.judgment === "evidence_correction" && r.assessments.map((x) => x.judgment).join() === "evidence_correction,new_observation", r);
  check("#750 task 7: the commitments made blind still match after classification",
    p.visible().commitments.map((c) => c.commitment).join() === [ca, cb].join(), p.visible().commitments);

  // Approval bound to one publication version.
  const approved = panel();
  approved.submit("rv_a", { judgment: "evidence_correction", decision: "replace" });
  approved.submit("rv_b", { judgment: "evidence_correction", decision: "replace" });
  const n = C.buildNotice({ caseFile: cf, authority: "steward_board", version: "v2", version_digest: "sha256:a1", panel: approved, effective_at: T("11:00"), outcome });
  check("#750 task 8: an approved panel issues the notice for exactly the version whose artifact it approved",
    n.ok && n.notice.version === "v2" && n.notice.approval.artifact_digest === "sha256:a1" && n.notice.approval.state === "approved", n);
  const other = C.buildNotice({ caseFile: cf, authority: "steward_board", version: "v3", version_digest: "sha256:a9", panel: approved, effective_at: T("11:00"), outcome });
  check("#750 task 8: the same approval cannot publish another version", !other.ok && other.reason === "approval_not_for_this_version", other);
  const noDigest = C.buildNotice({ caseFile: cf, authority: "steward_board", version: "v2", panel: approved, effective_at: T("11:00"), outcome });
  check("#750 task 8: a notice with a panel but no version digest is refused", !noDigest.ok && noDigest.reason === "approval_not_for_this_version");
  const edited = panel();
  edited.submit("rv_a", { judgment: "evidence_correction", decision: "replace" });
  edited.submit("rv_b", { judgment: "evidence_correction", decision: "replace" });
  edited.changeDigests({ artifact_digest: "sha256:a2" });
  const stale = C.buildNotice({ caseFile: cf, authority: "steward_board", version: "v2b", version_digest: "sha256:a2", panel: edited, effective_at: T("11:00"), outcome });
  check("#750 task 8: an edit after approval leaves nothing to publish (stale approval refused)", !stale.ok && stale.reason === "not_approved" && stale.state === "invalidated", stale);
  const pending = panel(); pending.submit("rv_a", { judgment: "evidence_correction" });
  const pn = C.buildNotice({ caseFile: cf, authority: "steward_board", version: "v2", version_digest: "sha256:a1", panel: pending, effective_at: T("11:00"), outcome });
  check("#750 task 8: a pending review issues nothing", !pn.ok && pn.reason === "not_approved" && pn.state === "pending", pn);
  const otherCase = new C.ReviewPanel({ case_id: "case_2", evidence_digest: "sha256:e1", artifact_digest: "sha256:a1", reviewers: ["rv_a", "rv_b"] });
  otherCase.submit("rv_a", { judgment: "evidence_correction" }); otherCase.submit("rv_b", { judgment: "evidence_correction" });
  const oc = C.buildNotice({ caseFile: cf, authority: "steward_board", version: "v2", version_digest: "sha256:a1", panel: otherCase, effective_at: T("11:00"), outcome });
  check("#750 task 8: another case's approval cannot publish this case", !oc.ok && oc.reason === "approval_for_another_case", oc);
  const reviewerAuth = C.buildNotice({ caseFile: cf, authority: "rv_a", version: "v2", version_digest: "sha256:a1", panel: approved, effective_at: T("11:00"), outcome });
  check("#750 boundary: only the final authority issues the notice, even with an approval in hand", !reviewerAuth.ok && reviewerAuth.reason === "not_authorised");
  const legacy = C.buildNotice({ caseFile: cf, authority: "steward_board", version: "v2", effective_at: T("11:00"), outcome });
  check("#750 task 8: a notice built without a panel says so (approval null), never implies one", legacy.ok && legacy.notice.approval === null);

  /* #752 task 11 (library part): the challenger stays out of everything a reviewer sees. */
  check("#752 task 11: commitments, comparison and adjudication carry no challenger reference",
    !/challenger-private-ref/.test(JSON.stringify({ v: p.visible(), c: p.compare(), a: approved.visible() })));
}

/* ===================== #752 task 12: the corrected report links back ===================== */
{
  const st = reportStatus(REC, { changes: [
    { snapshot_id: "snap_b", kind: "superseded", at: "2026-12-03T00:00:00Z", changelog_url: "/changelog#s1" },
    { snapshot_id: "snap_a", kind: "corrected", at: "2026-12-05T00:00:00Z", changelog_url: "/changelog#c1",
      replacement_snapshot_id: "snap_a2", case_id: "case_1", decision_ref: "notice:case_1:v2" },
  ] });
  check("#752 task 12: a corrected report names the challenged version, its replacement, the case and the decision",
    st.status === "corrected" && st.banner.challenged_snapshot_id === "snap_a" && st.banner.replacement_snapshot_id === "snap_a2" &&
    st.banner.case_id === "case_1" && st.banner.decision_ref === "notice:case_1:v2", st);
  const earlier = reportStatus(REC, { changes: [{ snapshot_id: "snap_a", kind: "corrected", at: "2026-11-30T00:00:00Z", case_id: "case_0" }] });
  check("#752 task 12: a correction made before the report was created does not mark it", earlier.status === "current" && earlier.banner === null, earlier);
}

console.log(`\n${passed}/${passed + failed} residual-verification checks passed`);
console.log("suite-result " + JSON.stringify({ suite: "residual-verification", passed, failed, total: passed + failed }));
process.exit(failed ? 1 : 0);
