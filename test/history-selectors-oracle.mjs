// Independent oracle for the observed / available / restated selectors (#746).
// Written by a session that did not author validation/lib/history-selectors.js
// (S33). The receipts are built here from scratch: different subject, values
// and clock times from the authors' case-0955 fixture. Every expected value
// is taken from the wording of #746's acceptance criteria, not from the module.
// Offline and synthetic.
import * as H from "../validation/lib/history-selectors.js";

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + "  →  " + JSON.stringify(detail)); }
}
const T = (hm) => `2026-11-14T${hm}:00Z`;
const MANIFESTS = [{ id: "svc_o", from: T("00:00"), until: null, selects: ["man_o"] }];
let n = 0;
/** One receipt; times are HH:MM on 2026-11-14 (UTC). */
function rc(o) {
  const id = o.id || `oc_${++n}`;
  const acc = o.access === undefined ? o.acq : o.access;
  return {
    id, subject: o.subject || "ast_oracle", metric: "price", unit: "USD", kind: o.kind || "quote", value: String(o.value),
    effective_at: T(o.eff), effective_ref: `blk_${o.eff.replace(":", "")}`,
    known_by: o.acq ? { at: T(o.acq), proof: "synthetic:oracle-log" } : null,
    acquired_at: o.acq ? T(o.acq) : null, admitted_at: o.adm ? T(o.adm) : null,
    manifest: o.manifest || "man_o", collector: o.collector || "col_o", digest: o.digest || `sha256:${id}`,
    revision_of: o.revision_of || null, correction: o.correction || null, transform: "tr_identity/1", rights_ref: "lic_oracle",
    path: o.path || "path_o", claim_root: o.root || `root_${id}`, upstream: o.upstream || "evidenced",
    access: acc ? [{ observer: "study-o", at: T(acc), proof: "synthetic:access", recorded_at: T(o.recorded || acc) }] : [],
    identity: { mapped_at: T(o.mapped || "08:00") },
  };
}
const val = (h, subject = "ast_oracle") => (h.rows.find((r) => r.subject === subject) || {}).value ?? null;
const why = (h, id) => (h.excluded || []).find((e) => e.id === id)?.reason ?? null;
const op = (rs, c) => H.asOperated(rs, { cutoff: T(c), serviceManifests: MANIFESTS });
const av = (rs, c) => H.asAvailable(rs, { cutoff: T(c), observer: "study-o" });
const re = (rs, decision, review) => H.restated(rs, { decisionCutoff: T(decision), reviewCutoff: T(review) });

// Criterion 1, transposed: 250 effective 13:40, available 13:44, admitted 13:45; cutoff 14:00.
const base = rc({ id: "o_250", value: 250, eff: "13:40", acq: "13:44", adm: "13:45" });
const fix = rc({ id: "o_240", value: 240, eff: "13:40", acq: "14:19", adm: "14:20", revision_of: "o_250", correction: "issuer_restatement" });
const later = rc({ id: "o_260", value: 260, eff: "14:05", acq: "14:06", adm: "14:07" });
const all = [base, fix, later];
check("criterion 1: both contemporary views at 14:00 show 250", val(op(all, "14:00")) === "250" && val(av(all, "14:00")) === "250", [op(all, "14:00").rows, av(all, "14:00").rows]);
check("criterion 1: the correction admitted 14:20 appears only in the 14:30 restatement",
  val(re(all, "14:00", "14:30")) === "240" && val(re(all, "14:00", "14:10")) === "250" && val(op(all, "14:30")) !== "240", re(all, "14:00", "14:30").rows);
check("criterion 1: the later 14:05 state (260) does not replace the 14:00 state in any 14:00 history",
  val(op(all, "14:00")) === "250" && val(av(all, "14:00")) === "250" && val(re(all, "14:00", "14:30")) === "240");
// A state announced in advance (acquired and admitted 13:50, effective 14:05) is not yet effective at 14:00.
const preAnnounced = rc({ id: "o_pre", value: 270, eff: "14:05", acq: "13:50", adm: "13:51" });
check("a state acquired before the cutoff but effective after it is in no 14:00 history",
  val(op([base, preAnnounced], "14:00")) === "250" && val(av([base, preAnnounced], "14:00")) === "250" && val(re([base, preAnnounced], "14:00", "14:30")) === "250",
  [op([base, preAnnounced], "14:00").rows, av([base, preAnnounced], "14:00").rows]);
check("criterion 1: at a 14:10 cutoff the 260 state is simply the current state, not a correction", val(op(all, "14:10")) === "260" && val(re(all, "14:00", "14:30")) === "240");

// Criterion 2: delayed acquisition, availability evidence, no backdating.
const late = rc({ id: "o_late", value: 250, eff: "13:40", acq: "14:05", adm: "14:06", access: "13:44" });
check("criterion 2: acquisition delayed to 14:05 → as-operated input missing at 14:00", val(op([late], "14:00")) === null && why(op([late], "14:00"), "o_late") === "acquired_after_cutoff", op([late], "14:00"));
check("criterion 2: the study may use 250 with demonstrated 13:44 availability", val(av([late], "14:00")) === "250");
const backdated = rc({ id: "o_bd", value: 250, eff: "13:40", acq: "13:44", adm: "13:45", access: "13:44", recorded: "14:12" });
check("criterion 2: availability first recorded at 14:12 cannot be backdated to 13:44", val(av([backdated], "14:00")) === null && why(av([backdated], "14:00"), "o_bd") === "availability_backdated");
const mappedLate = rc({ id: "o_map", value: 250, eff: "13:40", acq: "13:44", adm: "13:45", mapped: "14:15" });
check("criterion 2: an identity mapping first learned at 14:15 cannot be backdated", val(av([mappedLate], "14:00")) === null && why(av([mappedLate], "14:00"), "o_map") === "identity_mapped_after_cutoff");
const noAccess = rc({ id: "o_na", value: 250, eff: "13:40", acq: "13:44", adm: "13:45", access: null });
check("criterion 2: no access evidence → availability unknown, never available", val(av([noAccess], "14:00")) === null && why(av([noAccess], "14:00"), "o_na") === "availability_unknown");
const unknownAcq = rc({ id: "o_ua", value: 250, eff: "13:40", acq: null, adm: "13:45", access: "13:44" });
check("an unknown acquisition time is excluded from as-operated with its own reason", why(op([unknownAcq], "14:00"), "o_ua") === "acquisition_unknown");
const offManifest = rc({ id: "o_off", value: 250, eff: "13:40", acq: "13:44", adm: "13:45", manifest: "man_shadow" });
check("a receipt outside the service manifest is not 'as operated' even if available", val(op([offManifest], "14:00")) === null && val(av([offManifest], "14:00")) === "250");

// Restatement adversaries.
const override = rc({ id: "o_ovr", value: 1, eff: "13:40", acq: "14:19", adm: "14:20", revision_of: "o_250", correction: "analyst_override" });
check("a correction kind that is not permitted is never applied", val(re([base, override], "14:00", "14:30")) === "250" && why(re([base, override], "14:00", "14:30"), "o_ovr") === "correction_not_permitted");
const otherState = rc({ id: "o_oth", value: 2, eff: "13:50", acq: "14:19", adm: "14:20", revision_of: "o_250", correction: "issuer_restatement" });
check("a 'correction' of a different effective state is refused", val(re([base, otherState], "14:00", "14:30")) === "250" && why(re([base, otherState], "14:00", "14:30"), "o_oth") === "different_effective_state");
const chained = rc({ id: "o_239", value: 239, eff: "13:40", acq: "14:24", adm: "14:25", revision_of: "o_240", correction: "collector_fix" });
check("chained permitted corrections apply in admission order up to the review cutoff",
  val(re([base, fix, chained], "14:00", "14:30")) === "239" && val(re([base, fix, chained], "14:00", "14:22")) === "240");

// Criterion 3: duplicate delivery and independence.
const d1 = rc({ id: "o_d1", value: 250, eff: "13:40", acq: "13:44", adm: "13:45", path: "path_1", root: "root_one" });
const d2 = rc({ id: "o_d2", value: 250, eff: "13:40", acq: "13:44", adm: "13:45", path: "path_2", root: "root_one" });
const d3 = rc({ id: "o_d3", value: 250, eff: "13:40", acq: "13:44", adm: "13:45", path: "path_3", root: "root_one" });
const e = H.economicInputs([d1, d2, d3]);
check("criterion 3: three delivery paths sharing one claim are one economic input", e.count === 1 && e.inputs[0].paths.length === 3, e);
const u = rc({ id: "o_u", value: 250, eff: "13:40", acq: "13:44", adm: "13:45", root: "root_two", upstream: "unresolved" });
const mi = H.meetsIndependence([d1, d2, d3, u], 2);
check("criterion 3: an unresolved upstream cannot satisfy a two-source independence requirement", mi.ok === false && mi.independent === 1 && mi.unresolved === 1, mi);
const dup = { ...d1, id: "o_d1_again" };
check("a byte-identical redelivery (same digest) is dropped as a duplicate", H.dedupeDeliveries([d1, dup]).duplicates.length === 1);

// Criterion 4 with criterion 1's cutoffs: a second, independent source that disagrees by 10%.
// "Observed" and "available" at 14:00 cannot depend on evidence that first arrives at 15:00.
const rival = (hm) => rc({ id: `o_rival_${hm}`, value: 225, eff: "13:40", acq: hm, adm: hm });
const hist = (r) => H.replay({ receipts: [base, r], service_manifests: MANIFESTS, cutoffs: { decision: T("14:00"), review: T("14:30") }, observer: "study-o" }, () => "ok").histories;
const seen = (r) => Object.fromEntries(H.HISTORIES.map((h) => [h, val(hist(r)[h])]));
check("criterion 4: a contradiction that arrives after every cutoff withholds nothing", JSON.stringify(seen(rival("15:00"))) === '{"as_operated":"250","as_available":"250","restated":"250"}', seen(rival("15:00")));
check("criterion 4: one that arrives before the review withholds the restated value only", JSON.stringify(seen(rival("14:10"))) === '{"as_operated":"250","as_available":"250","restated":null}', seen(rival("14:10")));
check("criterion 4: one known by the decision withholds the value everywhere", Object.values(seen(rival("13:50"))).every((v) => v === null), seen(rival("13:50")));

// Determinism: the same inputs in any order give the same histories.
const shuffled = [later, fix, base];
const sig = (rs) => JSON.stringify([op(rs, "14:00").rows, av(rs, "14:00").rows, re(rs, "14:00", "14:30").rows]);
check("input order does not change any of the three histories", sig(all) === sig(shuffled));
check("the three histories stay labelled and distinguishable", [op(all, "14:00"), av(all, "14:00"), re(all, "14:00", "14:30")].map((h) => h.history).join() === H.HISTORIES.join(), [op(all, "14:00").history]);

console.log(`\n${pass}/${pass + fail} history-selectors-oracle checks passed`);
console.log("suite-result " + JSON.stringify({ suite: "history-selectors-oracle", passed: pass, failed: fail, total: pass + fail }));
process.exit(fail ? 1 : 0);
