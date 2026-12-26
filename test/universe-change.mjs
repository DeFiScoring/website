// Universe configuration gate (#241): synthetic fixtures, offline.
// Covers the #241 acceptance items this module can carry without a route:
// mutations need the data-steward permission, a reason and step-up, and
// produce a before/after audit input; a source without a recorded basis
// cannot be enabled and the refusal names the missing field; analyst and
// auditor fixtures can preview and cannot mutate.
import { REQUIRED_DECISIONS } from "../worker/lib/source-activation.js";
import { USE_GATES } from "../worker/lib/gateway-eligibility.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import {
  decideUniverseChange, previewUniverseChange, basisGap, diff,
  AUDIT_ACTIONS, BASIS_FIELDS, REFUSALS, KINDS, PERMISSION, UNIVERSE_CHANGE_VERSION,
} from "../worker/lib/universe-change.js";
import { ACTIONS } from "../worker/lib/audit.js";
import { recordDecision, decisionAt, EXCLUSION_REASONS } from "../worker/lib/inclusion.js";
import { registerProblems } from "../worker/lib/licence-register.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

const NOW = Date.UTC(2026, 11, 18, 12);
const DAY = 86400000;

// ---- role model fixture, shaped like #359's authorize() --------------------------------
// The matrix rows below are the ones #239 lists for these roles. When
// worker/lib/permissions.js reaches main, the block at the end checks the
// real matrix agrees.
const MATRIX = {
  data_steward: ["universe.read", "universe.configure"],
  analyst: ["universe.read"],
  auditor: ["universe.read"],
};
const authorize = (role, permission) => ({ permission, allow: (MATRIX[role] ?? []).includes(permission), reason: (MATRIX[role] ?? []).includes(permission) ? "role_allows" : "role_lacks_permission" });
const actor = (role) => ({ id: `usr_${role}`, role });
const STEP_OK = { required: true, ok: true };

// ---- licence register fixture (source-licences/1), synthetic ---------------------------
const lic = (id, over = {}) => ({
  licence_id: id, source: "src-a", state: "active", redistribution: "api", attribution: null,
  upstreams: ["src-a-upstream"], effective: "2026-12-01", expires: null, decision_ref: "#195-fixture", reviewer: "data_steward", ...over,
});
const register = {
  schema: "source-licences/1",
  licences: [
    lic("lic-ok"),
    lic("lic-review", { state: "under_review", decision_ref: null, effective: null }),
    lic("lic-nodecision", { decision_ref: null }),
    lic("lic-noreviewer", { reviewer: null }),
    lic("lic-display", { redistribution: "display_only" }),
    lic("lic-expired", { expires: "2026-12-10" }),
    lic("lic-other", { source: "src-b" }),
  ],
};
const ACTIVATION = {
  admission: { decision: "admitted", slug: "fixture" },
  gates: [...new Set(Object.values(USE_GATES).flat())].map((id) => ({ id, status: "pass", reviewer: "role:owner", reviewed_on: "2026-12-01", expires_on: "2027-12-01" })),
  packet: { decisions: REQUIRED_DECISIONS.map((id) => ({ id, required_for: ["live_activation"], decided_on: "2026-12-02", effect: "permits", ...(id.startsWith("D07") ? { networks: ["fixture"] } : {}) })) },
};
const source = (licence_id, enabled = {}) => ({ version: 4, source: { source_id: "src-a", licence_id, enabled } });
const enable = (use = "public_rating") => ({ kind: "source.enable", base_version: 4, source_id: "src-a", use });

const subjectCurrent = { version: 2, subject: { decision: "included", reason_code: null, override_expires_at: null } };
const exclude = (over = {}) => ({ kind: "subject.set", base_version: 2, subject: { subject_type: "asset", subject_id: "ast_fixture01" },
  decision: "excluded", reason_code: EXCLUSION_REASONS[0], expires_at: NOW + 30 * DAY, ...over });

const steward = (change, current, over = {}) => decideUniverseChange({
  change, current, reason: "fixture: steward review of a synthetic subject", actor: actor("data_steward"),
  authz: authorize("data_steward", PERMISSION), stepUp: STEP_OK, register, activation: ACTIVATION, now: NOW, ...over,
});

// ---- 1. the contract -------------------------------------------------------------------
check("contract: three kinds, versioned", KINDS.length === 3 && UNIVERSE_CHANGE_VERSION === "universe-change/1");
// lic-nodecision is deliberately invalid: the register validator refuses an
// active entry with no decision_ref, and the gate must refuse it as well,
// in case an invalid register is ever loaded.
check("contract: the fixture register is valid except for the one deliberately invalid entry",
  JSON.stringify(registerProblems(register)) === JSON.stringify(["licence lic-nodecision: active without an owner decision_ref (no grant is assumed)"]), registerProblems(register));
check("contract: every audit action is critical, so a reason is always required",
  Object.values(AUDIT_ACTIONS).every((a) => a.criticality === "critical" && a.resource === "universe"));
{
  // Either the route has not added the rows yet, or it added exactly these.
  const states = Object.keys(AUDIT_ACTIONS).map((k) => !ACTIONS[k] ? "absent" : JSON.stringify(ACTIONS[k]) === JSON.stringify(AUDIT_ACTIONS[k]) ? "same" : "different");
  check("contract: audit.js ACTIONS has none of the universe rows yet, or has them unchanged", states.every((s) => s === "absent") || states.every((s) => s === "same"), states);
}

// ---- 2. subject.set: accepted path, before/after, audit input --------------------------
{
  const r = steward(exclude(), subjectCurrent);
  check("subject.set: a data steward with reason and step-up is accepted", r.status === "accepted" && r.new_version === 3, r);
  check("subject.set: before and after are the stored and the new decision",
    r.before.decision === "included" && r.after.decision === "excluded" && r.after.reason_code === EXCLUSION_REASONS[0] && r.after.override_expires_at === NOW + 30 * DAY, r);
  check("subject.set: the diff lists exactly the changed fields",
    JSON.stringify(r.diff.map((d) => d.field)) === JSON.stringify(["decision", "override_expires_at", "reason_code", "version"]), r.diff);
  check("subject.set: the audit input names action, target, actor role and reason, with allowlisted before/after",
    r.audit.action === "universe.subject.set" && r.audit.targetId === "asset:ast_fixture01" && r.audit.actor.role === "data_steward" &&
    /steward review/.test(r.audit.reason) && Object.keys(r.audit.after).every((k) => AUDIT_ACTIONS["universe.subject.set"].fields.includes(k)), r.audit);
  check("subject.set: the override record has the shape inclusion.recordDecision takes",
    r.override_record.override.actor === "steward:usr_data_steward" && r.override_record.override.expires_at === NOW + 30 * DAY && r.override_record.decided_at === NOW, r.override_record);
}

// ---- 3. refusals that do not depend on the source --------------------------------------
const refusal = (r) => (r.status === "refused" ? r.code : r.status);
check("refused: no reason (reason_required)", refusal(steward(exclude(), subjectCurrent, { reason: "   " })) === "reason_required");
check("refused: authorization not passed in (authorization_unchecked), fail closed", refusal(steward(exclude(), subjectCurrent, { authz: undefined })) === "authorization_unchecked");
check("refused: a decision for another permission (wrong_permission)", refusal(steward(exclude(), subjectCurrent, { authz: authorize("data_steward", "universe.read") })) === "wrong_permission");
check("refused: step-up not checked (step_up_unchecked), fail closed", refusal(steward(exclude(), subjectCurrent, { stepUp: undefined })) === "step_up_unchecked");
check("refused: step-up required and not satisfied (step_up_required)", refusal(steward(exclude(), subjectCurrent, { stepUp: { required: true, ok: false } })) === "step_up_required");
check("accepted: step-up not required by the policy", refusal(steward(exclude(), subjectCurrent, { stepUp: { required: false } })) === "accepted");
{
  const r = steward(exclude({ base_version: 1 }), subjectCurrent);
  check("refused: a change against a stale version is a conflict, naming the current version", r.code === "conflict" && r.current_version === 2, r);
}
check("refused: excluded with an unranked reason code (malformed_change, reason_code)", steward(exclude({ reason_code: "stale-data" }), subjectCurrent).field === "reason_code");
check("refused: included with a reason code", steward(exclude({ decision: "included", reason_code: EXCLUSION_REASONS[0] }), subjectCurrent).field === "reason_code");
check("refused: an override without expiry, expired, or longer than a year", ["missing", NOW - 1, NOW + 400 * DAY].every((e) => steward(exclude({ expires_at: e === "missing" ? undefined : e }), subjectCurrent).field === "expires_at"));
check("refused: 'pending' is not a steward decision", steward(exclude({ decision: "pending", reason_code: undefined }), subjectCurrent).field === "decision");
check("refused: no actor", refusal(decideUniverseChange({ change: exclude(), current: subjectCurrent, reason: "x", authz: authorize("data_steward", PERMISSION), stepUp: STEP_OK, now: NOW })) === "malformed_change");
check("every refusal code used is a declared one", ["reason_required", "authorization_unchecked", "wrong_permission", "forbidden", "step_up_unchecked", "step_up_required", "conflict", "basis_missing", "activation_blocked", "no_change", "malformed_change"].every((c) => REFUSALS.includes(c)));

// ---- 4. analyst and auditor: read and preview, never mutate ----------------------------
for (const role of ["analyst", "auditor"]) {
  const r = decideUniverseChange({ change: exclude(), current: subjectCurrent, reason: "fixture", actor: actor(role), authz: authorize(role, PERMISSION), stepUp: STEP_OK, now: NOW });
  check(`${role}: a mutation is refused as forbidden, with step-up satisfied`, r.status === "refused" && r.code === "forbidden" && !("audit" in r) && !("override_record" in r), r);
  check(`${role}: holds universe.read, so the console sections and a preview are readable`, authorize(role, "universe.read").allow);
}
{
  const p = previewUniverseChange({ change: exclude(), current: subjectCurrent, now: NOW });
  check("preview: shows the diff and writes nothing (no audit input, no override record)", p.status === "preview" && p.diff.length === 4 && !("audit" in p) && !("override_record" in p), p);
  const pb = previewUniverseChange({ change: enable(), current: source("lic-nodecision"), register, activation: ACTIVATION, now: NOW });
  check("preview: shows the basis refusal before anyone asks to apply", pb.status === "preview_refused" && pb.code === "basis_missing" && pb.missing_field === "decision_ref", pb);
}

// ---- 5. source.enable: no recorded basis, no enable; the refusal names the field -------
const cases = [
  ["no licence id on the source", source(null), "licence_id"],
  ["a licence id the register does not hold", source("lic-missing"), "licence_id"],
  ["a licence entry for another source", source("lic-other"), "licence_id"],
  ["a licence under review", source("lic-review"), "state"],
  ["an expired licence", source("lic-expired"), "state"],
  ["a display-only licence for the API use", source("lic-display"), "redistribution", "institutional_api"],
  ["no owner decision_ref", source("lic-nodecision"), "decision_ref"],
  ["no reviewer", source("lic-noreviewer"), "reviewer"],
];
for (const [what, current, field, use] of cases) {
  const r = steward(enable(use), current);
  check(`source.enable refused, ${what}: basis_missing names '${field}'`, r.status === "refused" && r.code === "basis_missing" && r.missing_field === field && !("audit" in r), r);
}
check("every missing_field a refusal can name is a declared basis field", cases.every(([, , f]) => BASIS_FIELDS.includes(f)));
check("an active entry with no effective date names 'effective'",
  basisGap({ source_id: "src-a", licence_id: "x" }, { licences: [lic("x", { effective: null })] }, "public_rating", NOW)?.missing_field === "effective");
check("an entry with no upstream lineage names 'upstreams'",
  basisGap({ source_id: "src-a", licence_id: "x" }, { licences: [lic("x", { upstreams: [] })] }, "public_rating", NOW)?.missing_field === "upstreams");
{
  const r = steward(enable(), source("lic-ok"), { activation: { ...ACTIVATION, admission: { decision: "deferred" } } });
  check("source.enable refused when the basis is recorded but the network admission is not (activation_blocked)", r.code === "activation_blocked" && r.blockers.includes("network_deferred"), r);
  const r2 = steward(enable(), source("lic-ok"), { activation: { ...ACTIVATION, packet: { decisions: [...ACTIVATION.packet.decisions, { id: "open-one", required_for: ["live_activation"], decided_on: null }] } } });
  check("source.enable refused while an owner decision for live activation is open", r2.code === "activation_blocked" && r2.blockers.includes("owner_decision_open-one"), r2);
  const r3 = steward(enable(), source("lic-ok"), { activation: undefined });
  check("source.enable with no activation context is refused, never assumed admitted", r3.code === "activation_blocked", r3);
}
{
  const r = steward(enable(), source("lic-ok"));
  check("source.enable accepted with a recorded basis, admission and gates", r.status === "accepted" && r.before.enabled === false && r.after.enabled === true && r.audit.action === "universe.source.enable" && r.audit.targetId === "src-a:public_rating", r);
  check("source.enable for one use does not enable another", r.after.use === "public_rating" && r.diff.every((d) => d.field !== "use"));
  check("enabling an already enabled use is refused (no_change), not re-audited", steward(enable(), source("lic-ok", { public_rating: true })).code === "no_change");
  const d = steward({ kind: "source.disable", base_version: 4, source_id: "src-a", use: "public_rating" }, source("lic-review", { public_rating: true }));
  check("source.disable needs no basis (switching a source off is always allowed to a steward), and is audited", d.status === "accepted" && d.after.enabled === false && d.audit.action === "universe.source.disable", d);
  const da = decideUniverseChange({ change: { kind: "source.disable", base_version: 4, source_id: "src-a", use: "public_rating" }, current: source("lic-ok", { public_rating: true }), reason: "x", actor: actor("analyst"), authz: authorize("analyst", PERMISSION), stepUp: STEP_OK, now: NOW });
  check("source.disable by an analyst is forbidden", da.code === "forbidden");
  check("a change naming another source than the stored one is malformed", steward({ ...enable(), source_id: "src-z" }, source("lic-ok")).field === "source_id");
}

// ---- 6. wording: a licence review is never a guarantee of compliance -------------------
{
  const outputs = [
    ...cases.map(([, current, , use]) => steward(enable(use), current)),
    steward(enable(), source("lic-ok")), previewUniverseChange({ change: enable(), current: source("lic-review"), register, activation: ACTIVATION, now: NOW }),
  ];
  const text = JSON.stringify(outputs).toLowerCase();
  check("no output calls a source compliant, lawful, approved or guaranteed", !/complian|lawful|legal|guarantee|approved|certif/.test(text), text.match(/complian|lawful|legal|guarantee|approved|certif/g));
  const src = fs.readFileSync(path.join(root, "worker/lib/universe-change.js"), "utf8");
  const strings = (src.match(/"[^"\n]*"/g) || []).join(" ").toLowerCase();
  check("no string literal in the module uses compliance or guarantee wording", !/complian|guarantee|lawful|certif/.test(strings));
}

// ---- 7. the override record goes through the real inclusion store ----------------------
{
  const db = new D1(path.join(root, "migrations"));
  const subject = { subject_type: "asset", subject_id: "ast_fixture01" };
  await recordDecision(db, { subject, result: { decision: "included", reasons: [], policy_version: "1.0.0", risk_rating_eligible: true, under_review: false }, decided_at: NOW - DAY, decided_by: "job:fixture" });
  const r = steward(exclude(), subjectCurrent);
  const applied = await recordDecision(db, r.override_record);
  const now = await decisionAt(db, subject, NOW + 1);
  check("store: the accepted override is applied by inclusion.recordDecision", applied.result === "applied", applied);
  check("store: the decision in force is the steward's exclusion, with its expiry", now?.decision === "excluded" && now.decided_by_kind === "steward" && now.override_expires_at === NOW + 30 * DAY, now);
}

// ---- 8. the diff helper ----------------------------------------------------------------
check("diff: identical snapshots give no rows; null and absent are the same", diff({ a: 1, b: null }, { a: 1 }).length === 0);

// ---- 9. agreement with the real role matrix once #239 reaches main ---------------------
{
  const p = path.join(root, "worker/lib/permissions.js");
  if (fs.existsSync(p)) {
    const perms = await import(p);
    const real = perms.PERMISSIONS?.["universe.configure"];
    check("#239: universe.configure is a mutating permission in the real matrix", real?.mutates === true, real);
    const M = perms.MATRIX ?? {};
    check("#239: data_steward holds universe.configure; analyst and auditor do not",
      M.data_steward?.includes(PERMISSION) && !M.analyst?.includes(PERMISSION) && !M.auditor?.includes(PERMISSION), M);
    check("#239: analyst and auditor hold universe.read", M.analyst?.includes("universe.read") && M.auditor?.includes("universe.read"));
    check("#239: the fixture matrix agrees with the real one for these three roles",
      Object.entries(MATRIX).every(([role, ps]) => ps.every((x) => M[role]?.includes(x)) && ["universe.read", PERMISSION].every((x) => ps.includes(x) === !!M[role]?.includes(x))), M);
  } else {
    console.log("NOTE  worker/lib/permissions.js is not on this base (#239 on the #359 stack); the fixture matrix stands in");
  }
}

check("no network request was attempted", fetched === 0, fetched);
const failed = results.filter((r) => !r.ok).length;
console.log(`\nuniverse-change: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
