// Wallet-feature purpose binding (#745). Offline, synthetic.
// Every case in test/fixtures/purpose-policy/cases.json is evaluated on every
// channel; the published matrix in docs/data-contracts/purpose-policy.md is
// rendered from the same run (`node test/purpose-policy.mjs --write` refreshes it).
//
//   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/purpose-policy.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as P from "../worker/lib/purpose-policy.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fx = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/purpose-policy/cases.json"), "utf8"));
const DOC = "docs/data-contracts/purpose-policy.md";
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + "  →  " + JSON.stringify(detail)); }
}
const roleAllows = (role, action) => (fx.roles[role] || []).includes(action);
const ctx = { grants: fx.grants, links: fx.links, disputes: fx.disputes, roleAllows };
const IDENTITY_RE = /0x[0-9a-f]{6}|ten_|acct_|pfo_|prt_|"(unlinked|possibly_linked|verified_for_use|contradicted)"|signed_message|subject/i;

check("fixture policy version matches the module", fx.policy_version === P.PURPOSE_POLICY_VERSION);
check("every fixture grant carries all ten bindings", fx.grants.every((g) => P.grantProblems(g).length === 0), fx.grants.map(P.grantProblems));

// ── the same fixture on reads, report jobs, partner API and AI tool requests ──
const rows = [];
for (const c of fx.cases) {
  const per = P.CHANNELS.map((ch) => P.decide({ ...c.request, channel: ch }, ctx));
  const same = per.every((d) => d.allowed === per[0].allowed && (d.code || null) === (per[0].code || null));
  const want = c.expected;
  const ok = same && per[0].allowed === want.allowed && (want.allowed || per[0].code === want.code);
  check(`${c.id}: ${c.why} → ${want.allowed ? "allowed" : want.code} on all four channels`, ok, per.map((d) => d.code || "allowed"));
  rows.push({ id: c.id, purpose: c.request.purpose, action: c.request.action, result: per[0].allowed ? "allowed" : per[0].code });
}
{
  const denials = fx.cases.flatMap((c) => P.CHANNELS.map((ch) => P.decide({ ...c.request, channel: ch }, ctx))).filter((d) => !d.allowed);
  check("no typed denial carries identity detail (address, tenant, account, subject, link state)", denials.every((d) => !IDENTITY_RE.test(JSON.stringify(d))),
    denials.filter((d) => IDENTITY_RE.test(JSON.stringify(d))));
  check("every denial code is a declared DENIALS value", denials.every((d) => Object.values(P.DENIALS).includes(d.code)));
}

// ── deny by default ──
{
  const req = fx.cases.find((c) => c.id === "pa_read_book_x").request;
  check("a missing decision (no grants on record) denies with no_authorization_decision",
    P.decide({ ...req, channel: "read" }, { ...ctx, grants: [] }).code === "no_authorization_decision");
  check("a grant missing any binding is not a decision", P.decide({ ...req, channel: "read" }, { ...ctx, grants: [{ ...fx.grants[0], challenge_route: "" }] }).code === "no_authorization_decision"
    && P.grantProblems({ ...fx.grants[0], challenge_route: "" }).includes("missing:challenge_route"));
  check("a missing role decision (#239 not injected) denies", P.decide({ ...req, channel: "read" }, { ...ctx, roleAllows: undefined }).code === "role_denied");
  check("an unknown channel denies", P.decide({ ...req, channel: "webhook" }, ctx).code === "unknown_channel");
  check("an invalid subject denies", P.decide({ ...req, channel: "read", subject: { subject_type: "wallet", subject_id: "0xnope" } }, ctx).code === "invalid_subject");
  check("an unparseable time is treated as expired, never as open-ended", P.decide({ ...req, channel: "read", at: "soon" }, ctx).code === "authorization_expired");
  check("tier is not an input: a Pro request equals a free one",
    JSON.stringify(P.decide({ ...req, channel: "read", tier: "pro" }, ctx)) === JSON.stringify(P.decide({ ...req, channel: "read", tier: "free" }, ctx)));
  check("every disabled purpose is pending a qualified review and lists no actions",
    Object.entries(P.PURPOSES).filter(([, p]) => !p.enabled).every(([, p]) => p.pending === "qualified_review" && p.actions.length === 0)
    && ["natural_person_credit", "marketing", "counterparty_diligence"].every((k) => P.PURPOSES[k].enabled === false));
  check("a protocol-only computation succeeds with no grants, links or role decision",
    P.decide({ ...fx.cases.find((c) => c.id === "protocol_only").request, channel: "ai_tool" }, {}).allowed === true);
}

// ── link states ──
{
  const L = P.LINK_STATES, use = "customer_portfolio_analysis";
  check("no claims → unlinked", P.linkState([], use) === L.unlinked);
  check("similar behaviour, shared-ownership guess and 0.999 model confidence → possibly_linked, never verified",
    P.linkState([{ kind: "behavior_similarity", confidence: 1 }, { kind: "shared_ownership_guess" }, { kind: "model_score", confidence: 0.999 }, { kind: "cluster_heuristic" }], use) === L.possibly_linked);
  check("a signed message for this use → verified_for_use", P.linkState([{ kind: "signed_message", use }], use) === L.verified_for_use);
  check("verification for another use does not carry over", P.linkState([{ kind: "signed_message", use: "counterparty_diligence" }], use) === L.possibly_linked);
  check("a contradiction overrides a verification", P.linkState([{ kind: "signed_message", use }, { kind: "x", contradicts: true }], use) === L.contradicted);
  check("a restriction overrides everything", P.linkState([{ kind: "signed_message", use }, { kind: "x", contradicts: true }, { kind: "x", restricted: true }], use) === L.restricted);
  check("a verifying claim without a stated use does not verify", P.linkState([{ kind: "owner_attestation" }], use) === L.possibly_linked);
}

// ── disputes, audit, fields ──
{
  const fact = Object.freeze({ id: "obs_1", stage: "chain_observation", label_id: "lbl_disputed", tx_hash: "0xsynthetic" });
  const recs = [fact, { id: "asm_1", stage: "assessment", label_id: "lbl_disputed" }, { id: "exp_1", stage: "assessment", label_id: "lbl_disputed", export: true }, { id: "asm_2", stage: "assessment", label_id: "lbl_other" }];
  const out = P.applyDispute(recs, "lbl_disputed");
  check("a disputed label suspends dependent assessments and exports", out[1].suspended && out[2].suspended && !out[3].suspended);
  check("the immutable chain fact is returned unchanged (same object, no flag)", out[0] === fact && !("suspended" in out[0]));

  const req = { ...fx.cases.find((c) => c.id === "disputed_assessment").request, channel: "partner_api" };
  const d = P.decide(req, ctx), a = P.auditRecord(req, d);
  check("a current decision keeps the policy version and challenge reference in its audit record",
    a.policy_version === P.PURPOSE_POLICY_VERSION && a.challenge_ref === "chg_portfolio_a" && a.code === "suspended_by_dispute");
  check("the audit record is minimal: nine keys and no subject, tenant, account or address",
    Object.keys(a).length === 9 && !/0x|ten_|acct_|subject|tenant/.test(JSON.stringify(a)), a);
  const ok = P.auditRecord({ ...req, label_id: undefined }, P.decide({ ...req, label_id: undefined }, ctx));
  check("an allowed decision records its grant id", ok.allowed && ok.grant_id === "grt_x" && ok.code === null);

  const proj = P.project({ chain_id: 1, tx_hash: "0x", email: "x@example.invalid", income: "1", geolocation: "x" }, "chain_observation", "customer_portfolio_analysis");
  check("projection keeps permitted fields and drops sensitive ones", JSON.stringify(Object.keys(proj.record)) === '["chain_id","tx_hash"]' && proj.dropped.join() === "email,geolocation,income");
  check("no purpose permits a sensitive-inference field at any stage",
    Object.keys(P.FIELD_POLICY).every((p) => P.STAGES.every((s) => P.permittedFields(s, p).every((f) => !P.SENSITIVE_FIELDS.includes(f))))
    && Object.values(P.FIELD_POLICY).every((p) => Object.values(p).every((s) => s.fields.every((f) => !P.SENSITIVE_FIELDS.includes(f)))));
  check("protocol monitoring permits no entity-hypothesis fields", P.permittedFields("entity_hypothesis", "protocol_monitoring").length === 0);
  check("downstream_action permits nothing for any purpose", Object.keys(P.PURPOSES).every((p) => P.permittedFields("downstream_action", p).length === 0));
  check("identity hypotheses are kept shorter than the assessments built on them",
    P.retentionDays("entity_hypothesis", "customer_portfolio_analysis") < P.retentionDays("assessment", "customer_portfolio_analysis"));
  check("disabled purposes have no retention", ["natural_person_credit", "marketing", "counterparty_diligence"].every((p) => P.STAGES.every((s) => P.retentionDays(s, p) === 0)));
}

// ── malformed context fails closed, never throws (#895 review; DFS-20261218-S02) ──
{
  const live = fx.cases.find((c) => c.expected.allowed && c.request.purpose === "customer_portfolio_analysis");
  const req = { ...live.request, channel: "read" };
  const g0 = fx.grants.find((g) => g.purpose === req.purpose && g.tenant === req.tenant);
  const safe = (f) => { try { return f(); } catch (e) { return { threw: e.message }; } };
  check("baseline: the live portfolio case is allowed with the fixture grants", P.decide(req, ctx).allowed === true);
  for (const [label, subjects] of [["a string", "wallet:x"], ["an object", { 0: g0.subjects[0] }], ["a number", 7]]) {
    check(`a grant whose subject set is ${label} is invalid`, P.grantProblems({ ...g0, subjects }).includes("bad:subjects"));
    const d = safe(() => P.decide(req, { ...ctx, grants: [{ ...g0, subjects }] }));
    check(`…and decide() returns a typed denial instead of throwing (${label})`, d.allowed === false && d.code === P.DENIALS.no_decision, d);
  }
  const d2 = safe(() => P.decide(req, { ...ctx, grants: { only: g0 } }));
  check("grants given as a non-array object deny with no_authorization_decision", d2.allowed === false && d2.code === P.DENIALS.no_decision, d2);
  check("an absent authorization context produces a typed denial", P.decide(req, null).code === P.DENIALS.no_decision);
  const assessment = { ...req, action: "read_assessment", label_id: "lbl_disputed" };
  for (const channel of P.CHANNELS) {
    const input = { ...assessment, channel };
    const malformed = safe(() => P.decide(input, { ...ctx, disputes: {} }));
    check(`invalid dispute context yields a typed denial on ${channel}`,
      malformed.allowed === false && malformed.code === P.DENIALS.no_decision);
    check(`set and array dispute decisions agree on ${channel}`,
      P.decide(input, { ...ctx, disputes: new Set(ctx.disputes) }).code === P.DENIALS.suspended_by_dispute
      && P.decide(input, ctx).code === P.DENIALS.suspended_by_dispute);
  }
  // Inherited property names are unknown, not policy entries.
  for (const name of ["__proto__", "constructor", "hasOwnProperty", "toString"]) {
    const dp = P.decide({ ...req, purpose: name }, ctx);
    check(`purpose "${name}" is unknown_purpose, not a disabled or known purpose`, dp.code === P.DENIALS.unknown_purpose, dp);
    const da = P.decide({ ...req, action: name }, ctx);
    check(`action "${name}" is unknown_action`, da.code === P.DENIALS.unknown_action, da);
    const a = P.auditRecord({ ...req, purpose: name, action: name }, da);
    check(`the audit record stores "unknown", never the inherited name "${name}"`, a.purpose === "unknown" && a.action === "unknown", a);
    check(`no fields and no retention for stage or purpose "${name}"`, P.permittedFields(name, req.purpose).length === 0 && P.permittedFields("assessment", name).length === 0 && P.retentionDays("assessment", name) === 0);
  }
  check("a grant with purpose \"constructor\" is unknown_purpose", P.grantProblems({ ...g0, purpose: "constructor" }).includes("unknown_purpose"));
  // The allowlist itself cannot be widened by a consumer.
  const st = P.FIELD_POLICY.customer_portfolio_analysis.assessment;
  check("every field-policy stage record and its fields array is frozen",
    Object.values(P.FIELD_POLICY).every((p) => Object.isFrozen(p) && Object.values(p).every((s) => Object.isFrozen(s) && Object.isFrozen(s.fields))));
  safe(() => st.fields.push("email_hash")); safe(() => { st.retention_days = 99999; });
  check("…so a consumer push or retention edit changes nothing", !P.permittedFields("assessment", "customer_portfolio_analysis").includes("email_hash") && P.retentionDays("assessment", "customer_portfolio_analysis") === 90);
}

// ── published matrix ──
const table =["| Case | Purpose | Action | Result (all four channels) |", "|---|---|---|---|",
  ...rows.map((r) => `| \`${r.id}\` | ${r.purpose} | ${r.action} | ${r.result === "allowed" ? "allowed" : "`" + r.result + "`"} |`)].join("\n");
const docPath = path.join(root, DOC);
let doc = fs.readFileSync(docPath, "utf8");
const re = /(<!-- matrix:start -->\n)([\s\S]*?)(<!-- matrix:end -->)/;
if (process.argv.includes("--write")) { doc = doc.replace(re, `$1${table}\n$3`); fs.writeFileSync(docPath, doc); }
check(`${DOC} matrix equals the rendered run (run \`node test/purpose-policy.mjs --write\`)`, (doc.match(re) || [])[2] === table + "\n");
check("contract lists the open decisions for #544 and #545 and makes no compliance claim",
  /#544/.test(doc) && /#545/.test(doc) && /no compliance/i.test(doc));

console.log(`\n${pass}/${pass + fail} purpose-policy checks passed`);
console.log("suite-result " + JSON.stringify({ suite: "purpose-policy", passed: pass, failed: fail, total: pass + fail }));
process.exit(fail ? 1 : 0);
