// Observed, available and restated histories (#746, evidence G3). Offline, synthetic.
// Fixture: validation/fixtures/history-selectors/case-0955.json (times UTC, 2026-12-01).
//
//   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/history-selectors.mjs
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as H from "../validation/lib/history-selectors.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FX = "validation/fixtures/history-selectors/case-0955.json";
const fx = JSON.parse(fs.readFileSync(path.join(root, FX), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const T = (hm) => `2026-12-01T${hm}:00Z`;
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + "  →  " + JSON.stringify(detail)); }
}
const only = (rs, ids) => rs.filter((r) => ids.includes(r.id));
const X = ["rcp_x_100", "rcp_x_92", "rcp_x_95"];
const val = (h, subject) => (h.rows.find((r) => r.subject === subject) || {}).value ?? null;
const op = (rs, cutoff = T("10:00")) => H.asOperated(rs, { cutoff, serviceManifests: fx.service_manifests });
const av = (rs, cutoff = T("10:00")) => H.asAvailable(rs, { cutoff, observer: "study-1" });
const re = (rs, review = T("10:30"), decision = T("10:00")) => H.restated(rs, { decisionCutoff: decision, reviewCutoff: review });

// ── receipts ──
check("every fixture receipt validates (observation identity: unit, effective ref, known-by proof, acquisition, admission, manifest, collector, digest, revision, transform, rights)",
  fx.receipts.every((r) => H.validateReceipt(r).ok), fx.receipts.map((r) => [r.id, H.validateReceipt(r).problems]).filter((x) => x[1].length));
{
  const bad = { ...clone(fx.receipts[0]), value: 100, acquired_at: "yesterday", rights_ref: "" };
  const p = H.validateReceipt(bad).problems.join(" | ");
  check("a float value, a non-ISO time and a missing rights reference are refused", /decimal string/.test(p) && /acquired_at/.test(p) && /rights_ref/.test(p), p);
  const unknown = { ...clone(fx.receipts[0]), acquired_at: null, known_by: null };
  check("an unknown time is allowed as an explicit null", H.validateReceipt(unknown).ok);
}

// ── acceptance 1: 10:00 cutoff ──
{
  const rs = only(fx.receipts, X);
  check("10:00: 100 (effective 09:55, available 09:57, admitted 09:58) appears in the as-operated view", val(op(rs), "ast_x") === "100");
  check("10:00: and in the as-available view", val(av(rs), "ast_x") === "100");
  const r30 = re(rs);
  check("10:30 restatement: the corrected 92 (admitted 10:22) replaces 100 for the same 09:55 state",
    val(r30, "ast_x") === "92" && r30.rows[0].restates === "rcp_x_100" && r30.rows[0].effective_at === T("09:55"));
  check("92 does not appear in either contemporary view", val(op(rs), "ast_x") !== "92" && val(av(rs), "ast_x") !== "92");
  check("a review cutoff before 10:22 restates nothing (still 100)", val(re(rs, T("10:15")), "ast_x") === "100");
  check("the later 10:10 state of 95 does not replace the earlier state: not in the 10:00 views, not in the 10:30 restatement",
    val(op(rs), "ast_x") === "100" && val(re(rs), "ast_x") === "92" && !re(rs).rows.some((r) => r.value === "95"));
  check("at a 10:15 cutoff the 10:10 state is simply the current state (95), not a correction", val(op(rs, T("10:15")), "ast_x") === "95" && op(rs, T("10:15")).rows[0].restates === null);
  const notPermitted = [...clone(rs), { ...clone(rs[1]), id: "rcp_x_80", digest: "sha256:x80", value: "80", correction: "not_permitted", admitted_at: T("10:25") }];
  check("a correction that is not permitted is excluded from the restatement and named", val(re(notPermitted), "ast_x") === "92" &&
    re(notPermitted).excluded.some((e) => e.id === "rcp_x_80" && e.reason === "correction_not_permitted"));
}

// ── acceptance 2: delayed acquisition, availability, no backdating ──
{
  const late = only(clone(fx.receipts), X); late[0].acquired_at = T("10:05");
  const o = op(late);
  check("first acquisition delayed to 10:05: the as-operated input is missing, with the reason", val(o, "ast_x") === null && o.excluded.some((e) => e.id === "rcp_x_100" && e.reason === "acquired_after_cutoff"));
  check("the study may still use 100, because 09:57 availability is demonstrated", val(av(late), "ast_x") === "100");
  const noAccess = only(clone(fx.receipts), X); noAccess[0].access = [];
  check("without availability evidence the study may not use it (availability_unknown)", val(av(noAccess), "ast_x") === null && av(noAccess).excluded.some((e) => e.reason === "availability_unknown"));
  const backdated = only(clone(fx.receipts), X); backdated[0].access = [{ observer: "study-1", at: T("09:57"), proof: "synthetic:claimed-later", recorded_at: T("10:40") }];
  check("availability first recorded at 10:40 cannot be backdated to 09:57", val(av(backdated), "ast_x") === null && av(backdated).excluded.some((e) => e.reason === "availability_backdated"));
  const otherObserver = only(clone(fx.receipts), X); otherObserver[0].access[0].observer = "study-2";
  check("access by another observer does not count for study-1", val(av(otherObserver), "ast_x") === null);
  const mappedLater = only(clone(fx.receipts), X); mappedLater[0].identity = { mapped_at: T("10:20") };
  check("an identity mapping first learned at 10:20 cannot be backdated", val(av(mappedLater), "ast_x") === null && av(mappedLater).excluded.some((e) => e.reason === "identity_mapped_after_cutoff"));
  const unknownAcq = only(clone(fx.receipts), X); unknownAcq[0].acquired_at = null;
  check("an unknown acquisition time is never treated as before the cutoff", op(unknownAcq).excluded.some((e) => e.reason === "acquisition_unknown"));
  const notSelected = clone(fx.service_manifests); notSelected[0].selects = ["man_other"];
  check("a receipt outside the service manifest in force is not as-operated",
    H.asOperated(only(fx.receipts, X), { cutoff: T("10:00"), serviceManifests: notSelected }).excluded.some((e) => e.reason === "not_in_service_manifest"));
}

// ── acceptance 3: independence and combination ──
{
  const w = fx.receipts.filter((r) => r.subject === "ast_w");
  const e = H.economicInputs(w.slice(0, 3));
  check("three delivery paths sharing one underlying claim count as one economic input", e.count === 1 && e.inputs[0].paths.length === 3);
  check("an unresolved upstream cannot satisfy an independence requirement of 2", !H.meetsIndependence(w, 2).ok && H.meetsIndependence(w, 2).independent === 1 && H.meetsIndependence(w, 2).unresolved === 1);
  check("the three paths do not vote three times: combining all four gives the median of 2 inputs", H.combine(w).ok && H.combine(w).inputs === 2);
  const r = fx.receipts.filter((x) => x.subject === "ast_r");
  check("a conversion rate and a market quote are not averaged", !H.combine(r).ok && H.combine(r).reason === "mixed_kinds");
}

// ── acceptance 4: versioned contradiction rule ──
{
  const rule = H.applyContradictionRule(fx.receipts);
  const names = rule.withheld.map((w) => `${w.claim.split("|")[0]}:${w.reason}`).sort();
  check("a material contradiction (100 vs 90, over 2%) and a mixed block reference withhold only those claims",
    JSON.stringify(names) === '["ast_y:material_contradiction","ast_z:mixed_block_reference"]' && rule.rule === "contradiction/1", names);
  check("both inputs are preserved with each withheld claim", rule.withheld.every((w) => w.inputs.length === 2));
  check("unaffected claims pass (ast_x, ast_w, ast_r)", ["ast_x", "ast_w", "ast_r"].every((s) => rule.passed.some((k) => k.startsWith(s + "|"))));
  const dup = [...clone(fx.receipts), { ...clone(fx.receipts.find((x) => x.id === "rcp_y_b")), id: "rcp_y_b_again" }];
  const rule2 = H.applyContradictionRule(dup);
  check("duplicate delivery (same digest) reproduces the same manifest hash and is reported", rule2.manifest_hash === rule.manifest_hash && rule2.duplicates.length === 1);
  const close = clone(fx.receipts); close.find((x) => x.id === "rcp_y_b").value = "99";
  check("a difference within tolerance (100 vs 99) is not withheld", !H.applyContradictionRule(close).withheld.some((w) => w.claim.startsWith("ast_y")));
  const unres = clone(fx.receipts); unres.find((x) => x.id === "rcp_y_b").upstream = "unresolved";
  check("an unresolved input cannot create a contradiction on its own", !H.applyContradictionRule(unres).withheld.some((w) => w.claim.startsWith("ast_y")));
}

// ── dependencies as timed events ──
{
  const at10 = Object.fromEntries(H.dependenciesAt(fx.dependencies, T("10:00")).map((d) => [d.id, d.state]));
  const at1030 = Object.fromEntries(H.dependenciesAt(fx.dependencies, T("10:30")).map((d) => [d.id, d.state]));
  check("a branch change is a timed event: collector b evidenced at 10:00, contradicted at 10:30", at10.dep_collector_b === "evidenced" && at1030.dep_collector_b === "contradicted");
  check("an edge with no evidence is unresolved", at10.dep_venue_w === "unresolved");
}

// ── acceptance 5: replay and denominators ──
{
  const decide = (r) => (Number(r.value) < 96 ? "alert" : "ok");
  const out = H.replay(fx, decide);
  check("replay keeps the three histories distinguishable", JSON.stringify(Object.keys(out.histories)) === JSON.stringify(H.HISTORIES) &&
    H.HISTORIES.every((h) => out.histories[h].history === h));
  check("the withheld claims are withheld in every history, and only those",
    H.HISTORIES.every((h) => out.histories[h].withheld.length === 2 && !out.histories[h].rows.some((r) => r.subject === "ast_y" || r.subject === "ast_z")));
  check("denominators: 13 receipts, 1 unresolved dependency, 1 decision reversal (100 ok → 92 alert), 2 withheld claims",
    out.denominators.receipts === 13 && out.denominators.unresolved_dependencies === 1 && out.denominators.decision_reversals === 1 && out.denominators.withheld_claims === 2, out.denominators);
  const noAcc = clone(fx); noAcc.receipts.find((r) => r.id === "rcp_x_100").access = [];
  check("unknown availability is counted in the denominator", H.replay(noAcc, decide).denominators.availability_unknown === 1);
  check("replay is deterministic", H.replay(clone(fx), decide).replay_hash === out.replay_hash);
  const cli = spawnSync(process.execPath, ["scripts/validation/history-replay.mjs", FX, "--json"], { cwd: root, encoding: "utf8" });
  const parsed = cli.status === 0 ? JSON.parse(cli.stdout) : null;
  check("the replay command prints the same machine-readable result", parsed && parsed.replay_hash === out.replay_hash, cli.stderr);
  const usage = spawnSync(process.execPath, ["scripts/validation/history-replay.mjs"], { cwd: root, encoding: "utf8" });
  check("the replay command without a fixture is a usage error (exit 2)", usage.status === 2);
}

console.log(`\n${pass}/${pass + fail} history-selectors checks passed`);
console.log("suite-result " + JSON.stringify({ suite: "history-selectors", passed: pass, failed: fail, total: pass + fail }));
process.exit(fail ? 1 : 0);
